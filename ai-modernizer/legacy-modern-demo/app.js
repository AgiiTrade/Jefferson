const $ = id => document.getElementById(id);

const accounts = {
  'CHK-10482': { label: 'Everyday Chequing', balance: 2350.00, limit: 500.00, rate: 0 },
  'CHK-88201': { label: 'Business Chequing', balance: 840.25, limit: 250.00, rate: 0 },
  'SAV-44017': { label: 'High Interest Savings', balance: 12640.80, limit: 0, rate: 0.0325 }
};

const scenarios = {
  payment: {
    name: 'PAYMENT POST', modern: 'Payment received', endpoint: 'POST /v1/accounts/{id}/payments', sign: '+',
    legacyCode: amount => `       IDENTIFICATION DIVISION.\n       PROGRAM-ID. PAYPOST.\n       PROCEDURE DIVISION.\n           IF WS-AMOUNT > ZERO\n              ADD WS-AMOUNT TO ACCT-BALANCE\n              MOVE '00' TO RETURN-CODE\n              WRITE AUDIT-RECORD\n           ELSE\n              MOVE '12' TO RETURN-CODE\n           END-IF.\n           GOBACK.`,
    run: (a, amount) => amount > 0
      ? { status:'POSTED', code:'00', balance:a.balance + amount, message:'Posted successfully · audit event emitted', events:['VSAM ACCOUNT UPDATE','GL POST CREDIT','AUDIT RECORD WRITE','RESPONSE MAP SEND'], states:['RECEIVED','VALIDATED','POSTED','AUDITED','RESPONDED'] }
      : { status:'REJECTED', code:'12', balance:a.balance, message:'Amount must be positive', events:['VALIDATION ERROR','AUDIT REJECT WRITE'], states:['RECEIVED','REJECTED','RESPONDED'] }
  },
  overdraft: {
    name: 'DEBIT REQUEST', modern: 'Debit declined', endpoint: 'POST /v1/accounts/{id}/debits', sign: '−',
    legacyCode: amount => `       PROGRAM-ID. DEBITCHK.\n       COMPUTE AVAILABLE-FUNDS =\n          ACCT-BALANCE + OVERDRAFT-LIMIT.\n       IF WS-AMOUNT > AVAILABLE-FUNDS\n          MOVE '51' TO RETURN-CODE\n          MOVE 'DECLINED' TO TXN-STATUS\n          WRITE AUDIT-RECORD\n       ELSE\n          SUBTRACT WS-AMOUNT FROM ACCT-BALANCE\n          MOVE '00' TO RETURN-CODE\n       END-IF.`,
    run: (a, amount) => amount > a.balance + a.limit
      ? { status:'DECLINED', code:'51', balance:a.balance, message:'Declined · insufficient available funds', events:['FUNDS CHECK','DECLINE EVENT WRITE','AUDIT RECORD WRITE','RESPONSE MAP SEND'], states:['RECEIVED','VALIDATED','FUNDS_CHECK','DECLINED','RESPONDED'] }
      : { status:'APPROVED', code:'00', balance:a.balance - amount, message:'Approved · debit posted', events:['FUNDS CHECK','VSAM ACCOUNT UPDATE','GL POST DEBIT','AUDIT RECORD WRITE'], states:['RECEIVED','VALIDATED','FUNDS_CHECK','POSTED','RESPONDED'] }
  },
  reversal: {
    name: 'PAYMENT REVERSAL', modern: 'Payment reversed', endpoint: 'POST /v1/payments/{id}/reversal', sign: '−',
    legacyCode: amount => `       PROGRAM-ID. PMTREVRS.\n       IF ORIGINAL-TXN-FOUND\n          IF REVERSAL-NOT-POSTED\n             SUBTRACT WS-AMOUNT FROM ACCT-BALANCE\n             MOVE 'REV' TO TXN-TYPE\n             WRITE GL-REVERSAL\n             WRITE AUDIT-RECORD\n             MOVE '00' TO RETURN-CODE\n          END-IF\n       END-IF.`,
    run: (a, amount) => amount <= a.balance
      ? { status:'REVERSED', code:'00', balance:a.balance - amount, message:'Reversal completed · original payment linked', events:['ORIGINAL TXN LOOKUP','VSAM ACCOUNT UPDATE','GL REVERSAL WRITE','AUDIT RECORD WRITE'], states:['RECEIVED','ORIGINAL_FOUND','VALIDATED','REVERSED','RESPONDED'] }
      : { status:'REJECTED', code:'51', balance:a.balance, message:'Reversal exceeds available balance', events:['ORIGINAL TXN LOOKUP','VALIDATION ERROR','AUDIT REJECT WRITE'], states:['RECEIVED','ORIGINAL_FOUND','REJECTED','RESPONDED'] }
  },
  interest: {
    name: 'INTEREST ACCRUAL', modern: 'Interest accrued', endpoint: 'POST /v1/accounts/{id}/interest-runs', sign: '+',
    legacyCode: amount => `       PROGRAM-ID. INTACCRL.\n       IF ACCOUNT-TYPE = 'SAV'\n          COMPUTE DAILY-INTEREST ROUNDED =\n             ACCT-BALANCE * ANNUAL-RATE / 365\n          ADD DAILY-INTEREST TO ACCT-BALANCE\n          WRITE INTEREST-HISTORY\n          WRITE AUDIT-RECORD\n          MOVE '00' TO RETURN-CODE\n       ELSE\n          MOVE '14' TO RETURN-CODE\n       END-IF.`,
    run: a => a.rate > 0
      ? (()=>{const interest=Math.round((a.balance*a.rate/365)*100)/100;return { status:'ACCRUED', code:'00', balance:a.balance + interest, applied:interest, message:'Daily interest accrued · ledger event emitted', events:['RATE TABLE READ','INTEREST CALCULATION','VSAM ACCOUNT UPDATE','INTEREST HISTORY WRITE'], states:['BATCH_STARTED','ACCOUNT_READ','CALCULATED','POSTED','CHECKPOINTED'] }})()
      : { status:'NOT ELIGIBLE', code:'14', balance:a.balance, applied:0, message:'Account is not interest-bearing', events:['RATE TABLE READ','ELIGIBILITY REJECT','AUDIT RECORD WRITE'], states:['BATCH_STARTED','ACCOUNT_READ','NOT_ELIGIBLE','CHECKPOINTED'] }
  }
};

const rules = [
  ['BR-001','Positive amount required','PaymentRequestValidator.requirePositive()'],
  ['BR-014','Available funds include approved overdraft','FundsPolicy.availableBalance()'],
  ['BR-031','A reversal must link to its original transaction','ReversalService.requireOriginal()'],
  ['BR-052','Interest posts only to eligible savings products','InterestPolicy.isEligible()']
];

function money(v){return new Intl.NumberFormat('en-CA',{style:'currency',currency:'USD',currencyDisplay:'narrowSymbol'}).format(v)}
function fixed(v){return Number(v).toFixed(2).padStart(11,'0')}
function eventRows(items, side){return items.map((e,i)=>`<div class="event"><b>${String(i+1).padStart(2,'0')} · ${e}</b><span>${side==='legacy'?'SYNC':'EVENT'}</span></div>`).join('')}
function codeJson(obj){return JSON.stringify(obj,null,2)}

function setIdle(){
  const s=scenarios[$('scenario').value], id=$('account').value, a=accounts[id], amount=Number($('amount').value||0);
  $('legacyAccount').textContent=id; $('legacyTxn').textContent=s.name; $('legacyAmount').textContent=fixed(amount); $('legacyStatus').textContent='READY'; $('legacyCode').textContent='00'; $('legacyBalance').textContent=fixed(a.balance);
  $('modernAccount').textContent=id; $('modernAccount').nextElementSibling.textContent=a.label; $('modernBalance').textContent=money(a.balance); $('modernType').textContent=s.modern; $('modernAmount').textContent=`${s.sign}${money(amount).replace('-','')}`; $('modernMessage').textContent='Ready to execute both implementations'; $('modernStatus').textContent='Ready to run'; $('modernRequest').textContent=s.endpoint;
  $('legacyCodeView').textContent=s.legacyCode(amount); $('modernCodeView').textContent=codeJson({status:'READY',accountId:id,amount});
  $('legacyEvents').innerHTML='<div class="event"><b>Waiting for transaction</b><span>IDLE</span></div>'; $('modernEvents').innerHTML='<div class="event"><b>Waiting for request</b><span>IDLE</span></div>';
}

function compareRow(name,l,m,pass){return `<div class="comparison-row"><span data-label="Observable">${name}</span><span data-label="Legacy">${l}</span><span data-label="Modern">${m}</span><span data-label="Result" class="${pass?'result-pass':'result-fail'}">${pass?'MATCH':'DRIFT'}</span></div>`}

function run(){
  const scenarioId=$('scenario').value, s=scenarios[scenarioId], id=$('account').value, a={...accounts[id]}, input=Number($('amount').value||0);
  const amount=scenarioId==='interest'?0:input;
  const legacy=s.run(a,amount);
  const modern=JSON.parse(JSON.stringify(legacy));
  if($('drift').checked){ modern.balance=Math.round((modern.balance+1)*100)/100; modern.code=modern.code==='00'?'00':'422'; modern.events=modern.events.filter((_,i)=>i!==modern.events.length-1); }
  const applied=legacy.applied??amount;
  $('legacyStatus').textContent=legacy.status; $('legacyCode').textContent=legacy.code; $('legacyBalance').textContent=fixed(legacy.balance); $('legacyAmount').textContent=fixed(applied); $('legacyEvents').innerHTML=eventRows(legacy.events,'legacy');
  $('modernBalance').textContent=money(modern.balance); $('modernAmount').textContent=`${s.sign}${money(applied).replace('-','')}`; $('modernMessage').textContent=modern.message; $('modernStatus').textContent=modern.status; $('modernStatusDot').style.background=modern.code==='00'?'#17a673':'#d25656'; $('modernEvents').innerHTML=eventRows(modern.events,'modern');
  $('modernCodeView').textContent=codeJson({requestId:'req_demo_10482',status:modern.code==='00'?'SUCCESS':'REJECTED',accountId:id,transactionType:scenarioId.toUpperCase(),appliedAmount:applied,newBalance:modern.balance,returnCode:modern.code,auditEvent:`banking.${scenarioId}.${modern.status.toLowerCase().replaceAll(' ','_')}`});
  const checks=[['Return code',legacy.code,modern.code],['Final balance',fixed(legacy.balance),fixed(modern.balance)],['Business status',legacy.status,modern.status],['Audit/event count',legacy.events.length,modern.events.length]];
  const all=checks.every(x=>String(x[1])===String(x[2]));
  $('comparisonRows').innerHTML=checks.map(x=>compareRow(...x,String(x[1])===String(x[2]))).join('');
  $('extensional').textContent=all?'PASS':'FAIL'; $('bisimulation').textContent=all?'PASS (bounded)':'FAIL'; $('rulesCount').textContent='4 / 4';
  $('verdictBadge').className=`verdict ${all?'pass':'fail'}`; $('verdictBadge').innerHTML=`<span></span>${all?'EQUIVALENT':'DRIFT DETECTED'}`;
  $('verdictTitle').textContent=all?'Observable behavior matches.':'Target behavior diverged.';
  $('verdictText').textContent=all?'Both implementations produced the same approved business outputs and compatible transition trace.':'Reliability Mesh blocked equivalence: inspect the highlighted output and event-count differences.';
  const modernStates=[...legacy.states]; if($('drift').checked) modernStates.splice(Math.max(1,modernStates.length-1),0,'UNEXPECTED_ADJUSTMENT');
  $('trace').innerHTML=`<div class="trace-steps">${legacy.states.map((x,i)=>`<span class="trace-step">L:${x}</span>${i<legacy.states.length-1?'<span class="trace-arrow">→</span>':''}`).join('')}</div><div class="trace-steps" style="margin-top:8px">${modernStates.map((x,i)=>`<span class="trace-step">M:${x}</span>${i<modernStates.length-1?'<span class="trace-arrow">→</span>':''}`).join('')}</div>`;
  $('evidence').scrollIntoView({behavior:'smooth',block:'start'});
}

$('ruleCards').innerHTML=rules.map(r=>`<article class="rule-card"><span>${r[0]}</span><h3>${r[1]}</h3><p>Traceable implementation mapping</p><div class="rule-link"><b>COBOL condition</b><i>→</i><b>${r[2]}</b></div></article>`).join('');
$('run').addEventListener('click',run); $('scenario').addEventListener('change',()=>{if($('scenario').value==='interest'){$('account').value='SAV-44017';$('amount').disabled=true}else{$('amount').disabled=false}setIdle()}); $('account').addEventListener('change',setIdle); $('amount').addEventListener('input',setIdle);
setIdle();
