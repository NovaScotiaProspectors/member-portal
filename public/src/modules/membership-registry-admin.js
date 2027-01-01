(function () {
  const {api,esc,showToast}=NSPA;
  const $=id=>document.getElementById(id);
  if(!$('registryPanel'))return;
  const root='/api/admin/membership-registry';
  const create=$('registryCreate'), link=$('registryLink'), record=$('registryRecord'), allocation=$('registryAllocate');
  const contact=$('registryContact'),transfer=$('registryTransfer'),preview=$('registrySyncPreview');
  const asData=f=>Object.fromEntries(new FormData(f));
  const money=v=>v==null?'—':(Number(v)/100).toLocaleString('en-CA',{style:'currency',currency:'CAD'});
  const name=r=>[r.first_name,r.last_name].filter(Boolean).join(' ');
  const label=r=>name(r)+' · '+(r.legacy_member_number||r.email||'Registry '+r.registry_id);
  const method=p=>({etransfer:'E-transfer',cash:'Cash',cheque:'Cheque',zeffy:'Zeffy'})[p.payment_method]||p.payment_method;
  const status=p=>({review:'Needs review',pending_account:'Awaiting account',applied:'Allocated',closed:'Closed'})[p.state]||p.state;
  let people=[],accounts=[],review=[],ledger=[],candidates=[];
  let generation=0;
  const empty=(n,t)=>'<tr><td class="admin-empty" colspan="'+n+'">'+esc(t)+'</td></tr>';
  const option=(v,t)=>'<option value="'+esc(v)+'">'+esc(t)+'</option>';
  async function pages(param=''){
    let rows=[],offset=0;
    do{
      const data=await api(root+'?'+param+'&offset='+offset);
      rows.push(...data.rows);offset=data.nextOffset;
      if(rows.length>5000)throw new Error('Too many records to display; contact administrator.');
    }while(offset!=null);
    return rows;
  }
  function renderPeople(){
    const q=$('registrySearch').value.trim().toLowerCase(),year=$('registryYear').value;
    const rows=people.filter(r=>[name(r),r.email,r.legacy_member_number,r.portal_member_id].join(' ').toLowerCase().includes(q)&&(!year||(r.membership_terms||[]).some(t=>String(t.membership_year)===year)));
    $('registryRows').innerHTML=rows.map(r=>{
      const terms=(r.membership_terms||[]).slice().sort((a,b)=>b.membership_year-a.membership_year);
      return '<tr><td><strong>'+esc(name(r))+'</strong><br>'+esc(r.legacy_member_number||'Registry '+r.registry_id)+'</td><td>'+esc(r.email||'—')+'<br>'+esc(r.phone||'')+'</td><td>'+esc(r.portal_member_id||'Not linked')+'</td><td>'+ (terms.map(t=>esc(t.category+' · '+t.expiry_date)).join('<br>')||'No payments allocated')+'</td></tr>';
    }).join('')||empty(4,'No matching registry members.');
  }
  function registryOptions(onlyUnlinked=false){
    return option('','Choose member')+people.filter(r=>!onlyUnlinked||!r.portal_member_id).map(r=>option(r.registry_id,label(r))).join('');
  }
  function render(){
    const selected=$('registryYear').value;
    const years=[...new Set(people.flatMap(r=>(r.membership_terms||[]).map(t=>t.membership_year)))].sort((a,b)=>b-a);
    $('registryYear').innerHTML=option('','All years')+years.map(y=>option(y,y)).join('');
    $('registryYear').value=years.map(String).includes(selected)?selected:'';
    renderPeople();
    link.elements.registryId.innerHTML=registryOptions(true);
    const linked=new Set(people.map(r=>r.portal_member_id).filter(Boolean));
    link.elements.memberId.innerHTML=option('','Choose portal account')+accounts.filter(a=>a.wix_member_id&&!linked.has(a.member_id)).map(a=>option(a.member_id,name(a)+' · '+a.email)).join('');
    contact.elements.registryId.innerHTML=registryOptions();
    transfer.elements.registryId.innerHTML=option('','Choose member')+people.filter(r=>r.portal_member_id).map(r=>option(r.registry_id,label(r))).join('');
    updateContact();updateTransfer();
    $('registryCandidateCount').textContent='('+candidates.length+' possible matches)';
    $('registryCandidates').innerHTML=candidates.map(c=>'<tr><td>'+esc(c.member_name)+'<br>'+esc(c.member_email)+'</td><td>'+esc(c.registry_name)+'<br>'+esc(c.registry_email||'')+'</td></tr>').join('')||empty(2,'No possible matches.');
    $('registryReviewCount').textContent='('+review.length+')';
    $('registryReviewRows').innerHTML=review.map(p=>'<tr><td>'+esc(p.external_reference)+'<br>'+esc(method(p))+'</td><td>'+esc([p.payer_first_name,p.payer_last_name].filter(Boolean).join(' '))+'<br>'+esc(p.payer_email||'')+'</td><td>'+esc(money(p.amount_cents))+' · '+esc(p.quantity??'Unknown')+'<br>'+esc(p.category)+'</td><td>'+esc(status(p))+'<br>'+esc(p.review_reason||'')+'</td><td><button class="secondary-btn admin-mini-btn" data-payment="'+esc(p.payment_id)+'">Review</button></td></tr>').join('')||empty(5,'No open payments.');
    $('registryLedger').innerHTML=ledger.map(p=>'<tr><td>'+esc(p.external_reference)+'<br>'+esc(method(p))+'</td><td>'+esc(p.paid_at?.slice(0,10)||'—')+'</td><td>'+esc(money(p.amount_cents))+'</td><td>'+esc(status(p))+'</td><td>'+esc(p.review_note||'—')+'</td></tr>').join('')||empty(5,'No recorded payments.');
    for(const btn of $('registryReviewRows').querySelectorAll('[data-payment]'))btn.addEventListener('click',()=>openPayment(review.find(p=>String(p.payment_id)===btn.dataset.payment)));
  }
  function selectedMember(form){return people.find(r=>String(r.registry_id)===form.elements.registryId.value);}
  function updateContact(){
    const r=selectedMember(contact);
    contact.elements.email.value=r?.email||'';
    contact.elements.confirmed.checked=false;
  }
  const normalizedName=r=>name(r).trim().toLowerCase();
  function updateTransfer(){
    const r=selectedMember(transfer);
    const old=accounts.find(a=>a.member_id===r?.portal_member_id);
    $('registryTransferFrom').textContent=old?old.email+' · '+old.member_id:(r?.portal_member_id||'Choose member');
    const linked=new Set(people.map(r=>r.portal_member_id).filter(Boolean));
    transfer.elements.toMemberId.innerHTML=option('','Choose replacement login')+accounts.filter(a=>r&&old&&a.wix_member_id&&!linked.has(a.member_id)&&normalizedName(a)===normalizedName(r)&&normalizedName(a)===normalizedName(old)).map(a=>option(a.member_id,name(a)+' · '+a.email)).join('');
    transfer.elements.confirmed.checked=false;
  }
  async function refresh(){
    const token=++generation;
    $('registryStatus').textContent='Loading registry…';
    $('registryRefresh').disabled=true;
    $('registryExport').disabled=true;
    try{
      const data=await Promise.all([pages(),pages('accounts=true'),pages('review=true'),pages('ledger=true'),pages('candidates=true')]);
      if(token!==generation)return;
      [people,accounts,review,ledger,candidates]=data;
      allocation.hidden=true;
      render();
      $('registryContent').hidden=false;
      $('registryExport').disabled=false;
      $('registryStatus').textContent=people.length+' registered members · '+review.length+' open receipts';
    }catch(e){if(token===generation){$('registryContent').hidden=true;$('registryStatus').textContent=e.message;}}
    finally{if(token===generation)$('registryRefresh').disabled=false;}
  }
  function openPayment(p){
    if(!p)return;
    allocation.reset();allocation.hidden=false;
    allocation.elements.paymentId.value=p.payment_id;
    $('registrySelectedPayment').textContent=method(p)+' · '+p.external_reference+' · '+money(p.amount_cents);
    const paidDay=p.paid_at&&new Intl.DateTimeFormat('en-CA',{timeZone:'America/Halifax',year:'numeric',month:'2-digit'}).formatToParts(new Date(p.paid_at));
    const y=Number(paidDay?.find(x=>x.type==='year')?.value), m=Number(paidDay?.find(x=>x.type==='month')?.value);
    allocation.elements.year.value=y?y+Number(m===12||(y===2026&&m===11)):new Date().getFullYear();
    const n=Number(p.quantity);
    const canAllocate=Number.isInteger(n)&&n>=1&&n<=20&&p.currency==='cad'&&Number(p.amount_cents)===n*(p.category==='regular'?3500:1500)&&p.paid_at;
    $('registryRecipients').innerHTML=canAllocate?Array.from({length:n},(_,i)=>'<div class="field"><label for="registryRecipient'+i+'">Recipient '+(i+1)+'</label><select id="registryRecipient'+i+'" name="recipient" required>'+registryOptions()+'</select></div>').join(''):'<p class="form-hint">This receipt cannot be allocated from its recorded details. Verify separately or close without allocation.</p>';
    allocation.querySelector('[data-action=allocate]').disabled=!canAllocate;
    allocation.scrollIntoView({block:'nearest',behavior:'smooth'});
  }
  async function submit(form,action,payload,reset=true){
    const buttons=[...form.querySelectorAll('button[type=submit]')];const old=buttons.map(b=>b.disabled);buttons.forEach(b=>b.disabled=true);
    try{
      await api(root+'/'+action,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
      showToast(action==='record'?'Payment recorded. Allocate it in the review queue.':'Membership registry updated.','success');
      if(reset)form.reset();updateAmount();
      await refresh();
      if(action==='record')$('registryReviewSection').open=true;
      document.dispatchEvent(new Event('membership-registry-changed'));
    }catch(e){showToast(e.message,'error');}
    finally{buttons.forEach((b,i)=>b.disabled=old[i]);}
  }
  function updateAmount(){const isZeffy=record.elements.method.value==='zeffy';$('registryZeffyVerification').hidden=!isZeffy;record.elements.zeffyVerified.required=isZeffy;record.elements.email.required=isZeffy;record.elements.reference.placeholder=isZeffy?'Original Zeffy payment ID (UUID)':'Unique receipt or transfer reference';if(!isZeffy)record.elements.zeffyVerified.checked=false;const amount=Number(record.elements.quantity.value)*(record.elements.category.value==='regular'?3500:1500);$('registryAmount').textContent=money(amount);return amount;}
  create.addEventListener('submit',e=>{e.preventDefault();submit(create,'create',asData(create));});
  link.addEventListener('submit',e=>{e.preventDefault();submit(link,'link',{...asData(link),confirmed:link.elements.confirmed.checked});});
  record.addEventListener('input',updateAmount);
  record.addEventListener('submit',e=>{e.preventDefault();submit(record,'record',{...asData(record),amountCents:updateAmount(),confirmed:record.elements.confirmed.checked,zeffyVerified:record.elements.zeffyVerified.checked});});
  allocation.querySelector('[data-action=close]').formNoValidate=true;
  allocation.addEventListener('submit',e=>{
    e.preventDefault();
    const action=e.submitter?.dataset.action||'allocate';
    if(!allocation.elements.confirmed.checked||allocation.elements.note.value.trim().length<5){showToast('Confirm review and add a verification note.','error');return;}
    const data={...asData(allocation),confirmed:true,recipientIds:new FormData(allocation).getAll('recipient')};
    if(!confirm(action==='allocate'?'Approve payment and grant the selected membership terms?':'Close this receipt without granting membership?'))return;
    submit(allocation,action,data);
  });
  $('registryCancel').addEventListener('click',()=>allocation.hidden=true);
  contact.elements.registryId.addEventListener('change',updateContact);
  transfer.elements.registryId.addEventListener('change',updateTransfer);
  contact.addEventListener('submit',e=>{
    e.preventDefault();const r=selectedMember(contact);if(!r)return;
    if(!confirm('Change this registry contact email? The login email will not change.'))return;
    submit(contact,'contact',{...asData(contact),previousEmail:r.email||'',confirmed:contact.elements.confirmed.checked});
  });
  transfer.addEventListener('submit',e=>{
    e.preventDefault();const r=selectedMember(transfer);if(!r)return;
    if(!confirm('Transfer paid access to the selected login and remove paid access from the old login?'))return;
    submit(transfer,'transfer',{...asData(transfer),fromMemberId:r.portal_member_id,confirmed:transfer.elements.confirmed.checked});
  });
  preview.elements.since.value=new Date(Date.now()-30*86400000).toISOString().slice(0,10);
  preview.addEventListener('submit',async e=>{
    e.preventDefault();const b=preview.querySelector('button');b.disabled=true;
    $('registrySyncResult').textContent='Checking Zeffy…';
    try{
      const r=await api(root+'/sync-preview',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(asData(preview))});
      $('registrySyncResult').textContent=r.state==='busy'?'A reconciliation is already running. Retry shortly.':
        'Read-only preview: '+r.scanned+' scanned · '+r.skipped+' already recorded · '+r.pending+' eligible for identity checks · '+r.review+' need review · '+r.ignored+' ignored. No changes made.';
    }catch(e){$('registrySyncResult').textContent=e.message;}finally{b.disabled=false;}
  });
  $('registryExport').addEventListener('click',()=>{
    // Registry email is the contact address, independent of the portal login.
    // Include all paid current terms (even unlinked members), not search results.
    const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Halifax',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
    const part=t=>parts.find(p=>p.type===t).value;
    const today=[part('year'),part('month'),part('day')].join('-');
    const paid=people.filter(r=>(r.membership_terms||[]).some(t=>t.expiry_date>=today));
    const group=$('registryExportGroup').value;
    const selected=group==='all'?people:group==='unlinked'?paid.filter(r=>!r.portal_member_id):
      group==='not-renewed'?people.filter(r=>(r.membership_terms||[]).length&&!paid.includes(r)):paid;
    const emails=[...new Set(selected.map(r=>String(r.email||'').trim().toLowerCase()).filter(e=>/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)))].sort();
    const missing=selected.filter(r=>!/^([^\s@]+)@[^\s@]+\.[^\s@]+$/.test(String(r.email||'').trim())).length;
    if(!emails.length){showToast('No email addresses for this group.','error');return;}
    if(!confirm('Download '+emails.length+' unique contact email addresses? '+missing+' selected member(s) have no valid contact email. Keep this file private.'))return;
    const cell=v=>'"'+(/^[=+@-]/.test(v)?"'"+v:v).replace(/"/g,'""')+'"';
    const blob=new Blob(['Email\r\n'+emails.map(cell).join('\r\n')+'\r\n'],{type:'text/csv;charset=utf-8'});
    const url=URL.createObjectURL(blob);
    const a=document.createElement('a');a.href=url;a.download='nspa-'+group+'-member-emails-'+today+'.csv';
    document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
  });
  $('registryRefresh').addEventListener('click',refresh);
  $('registrySearch').addEventListener('input',renderPeople);
  $('registryYear').addEventListener('change',renderPeople);
  updateAmount();refresh();
})();
