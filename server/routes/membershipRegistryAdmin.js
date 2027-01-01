const text = (v, max = 200) => typeof v === 'string' ? v.trim().slice(0,max) : '';
const id = v => /^[1-9]\d{0,14}$/.test(String(v)) ? Number(v) : null;
const validEmail = v => !v || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
const dateOK = v => /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0,10)===v;
const offsetOf = v => Math.max(0,Math.min(100000,Number.parseInt(v,10)||0));

function registerMembershipRegistryAdmin(app,{requireAdminApi,enabled,db,invalidate=()=>{},syncPreview,protectedEmails=[]}) {
  const root='/api/admin/membership-registry';
  function guard(req,res,next) {
    res.setHeader('Cache-Control','no-store');
    if (!enabled) return res.status(503).json({error:'Membership registry not enabled.'});
    if (!req.user?.memberId || req.user.accountStatus==='deactivated') return res.status(403).json({error:'Active staff account required.'});
    if(req.method==='POST' && !req.is('application/json')) return res.status(415).json({error:'JSON request required.'});
    next();
  }
  app.get(root,requireAdminApi,guard,async(req,res)=>{
    try {
      const offset=offsetOf(req.query.offset);
      const page='&limit=100&offset='+offset;
      const rows=req.query.candidates==='true' ? await db.rpc('membership_registry_candidates',{p_offset:offset})
        : req.query.accounts==='true' ? await db.select('members','select=member_id,first_name,last_name,email,account_status,wix_member_id,membership_status,membership_expiry&account_status=eq.active&order=member_id.asc'+page)
        : req.query.review==='true' ? await db.select('membership_payments','state=in.(review,pending_account)&order=payment_id.desc'+page)
        : req.query.ledger==='true' ? await db.select('membership_payments','order=payment_id.desc'+page)
        : await db.select('membership_registry','select=registry_id,legacy_member_number,portal_member_id,first_name,last_name,email,phone,membership_terms(membership_year,category,expiry_date,payment_id)&order=registry_id.asc'+page);
      res.json({rows,nextOffset:rows.length===100?offset+100:null});
    } catch {res.status(503).json({error:'Membership registry unavailable. Check migration and configuration.'});}
  });
  const actions={
    create(b) {
      const p_first=text(b.firstName,120),p_last=text(b.lastName,120),p_email=text(b.email).toLowerCase();
      if(!p_first||!p_last||!validEmail(p_email)) return null;
      return ['admin_registry_create',{p_first,p_last,p_email,p_number:text(b.legacyNumber,80),p_phone:text(b.phone,80)}];
    },
    link(b) {
      const p_registry=id(b.registryId),p_member=text(b.memberId,100);
      if(!p_registry||!p_member||b.confirmed!==true)return null;
      return ['admin_registry_link',{p_registry,p_member}];
    },
    contact(b) {
      const p_registry=id(b.registryId),p_email=text(b.email).toLowerCase(),p_previous=typeof b.previousEmail==='string'?b.previousEmail:null,p_note=text(b.note,500);
      if(!p_registry||typeof b.email!=='string'||b.email.length>200||p_previous===null||!validEmail(p_email)||p_note.length<5||b.confirmed!==true)return null;
      return ['admin_registry_contact',{p_registry,p_email,p_previous,p_note}];
    },
    transfer(b) {
      const p_registry=id(b.registryId),p_from=text(b.fromMemberId,100),p_to=text(b.toMemberId,100),p_note=text(b.note,500);
      if(!p_registry||!p_from||!p_to||p_from===p_to||p_note.length<5||b.confirmed!==true)return null;
      return ['admin_registry_transfer',{p_registry,p_from,p_to,p_note}];
    },
    record(b) {
      const p_method=text(b.method),p_reference=p_method==='zeffy'?text(b.reference,150).toLowerCase():text(b.reference,150),p_paid=text(b.paidDate,10),p_category=text(b.category),p_email=text(b.email).toLowerCase();
      const p_quantity=Number(b.quantity),p_amount=Number(b.amountCents);
      if(!['etransfer','cash','cheque','zeffy'].includes(p_method)||!p_reference||(p_method==='zeffy'&&(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(p_reference)||b.zeffyVerified!==true||!p_email))||!dateOK(p_paid)||!['regular','student'].includes(p_category)||!validEmail(p_email)||!Number.isInteger(p_quantity)||p_quantity<1||p_quantity>20||p_amount!==p_quantity*(p_category==='regular'?3500:1500)||b.confirmed!==true)return null;
      return ['admin_membership_record',{p_method,p_reference,p_paid,p_amount,p_quantity,p_category,p_payer:text(b.payer,200),p_email}];
    },
    allocate(b) {
      const p_payment=id(b.paymentId),p_year=Number(b.year),p_note=text(b.note,500);
      const p_recipients=Array.isArray(b.recipientIds)?b.recipientIds.map(id):[];
      if(!p_payment||!Number.isInteger(p_year)||p_year<2000||p_year>9998||p_note.length<5||!p_recipients.length||p_recipients.length>20||p_recipients.some(x=>!x)||new Set(p_recipients).size!==p_recipients.length||b.confirmed!==true)return null;
      return ['admin_membership_allocate',{p_payment,p_year,p_note,p_recipients}];
    },
    close(b) {
      const p_payment=id(b.paymentId),p_note=text(b.note,500);
      if(!p_payment||p_note.length<5||b.confirmed!==true)return null;
      return ['admin_membership_close',{p_payment,p_note}];
    }
  };
  app.post(root+'/:action',requireAdminApi,guard,async(req,res)=>{
    if(req.params.action==='sync-preview') {
      if(!syncPreview)return res.status(503).json({error:'Zeffy preview unavailable.'});
      const since=text(req.body?.since,10);
      if(!dateOK(since)||Date.parse(since)>Date.now()||Date.parse(since)<Date.now()-366*86400000)return res.status(400).json({error:'Choose a start date within the past year.'});
      try{return res.json(await syncPreview(since));}
      catch{return res.status(503).json({error:'Zeffy preview incomplete. Check provider configuration and retry.'});}
    }
    const action=Object.hasOwn(actions,req.params.action)?actions[req.params.action]:null;
    const call=action?.(req.body||{});
    if(!call)return res.status(400).json({error:'Check the required fields and verification confirmation.'});
    try{
      if(req.params.action==='transfer'){
        const accounts=await db.select('members','select=member_id,email_lc&'+db.eq('member_id',call[1].p_from));
        const targets=await db.select('members','select=member_id,email_lc&'+db.eq('member_id',call[1].p_to));
        if([...accounts,...targets].some(a=>protectedEmails.includes(a.email_lc)))return res.status(409).json({error:'Staff account transfer requires separate review.'});
      }
      const result=await db.rpc(call[0],{...call[1],p_actor:String(req.user.memberId)});
      for(const email of result.emails||[])invalidate(email);
      const {emails,...safe}=result;
      if (result.state === 'duplicate') return res.status(409).json({...safe,error:'This receipt reference is already recorded. Review it in the payment ledger.'});
      if (result.state === 'review') return res.status(409).json({...safe,error:'A possible matching registry member already exists. Check the registry before adding another.'});
      res.json(safe);
    }catch(e){
      // PostgREST errors can contain private row data. Allow only known fixed messages.
      const allowed=['Registry changed; refresh and retry','Invalid contact email','Contact email belongs to another registry record','Invalid account transfer','Account names must match for transfer','Source account has saved activity; transfer requires separate review','Destination has independent membership','Source has independent membership','Verification note required','Registry record missing or already linked','Portal account not eligible','Portal account already linked','No matching name or email','Student verification required','Invalid payment details','Payment not found','Payment closed','Receipt amount, quantity or recipients require review','Invalid membership year for payment date','Expired membership term requires historical import','Already processed by legacy portal','Registry member not found','Recipient already paid for year','Recipient account disabled','Recipient portal account already paid for year','Payment not open'];
      const message=allowed.find(m=>String(e.message).includes('"message":"'+m+'"'));
      res.status(message?409:503).json({error:message||'Could not complete registry operation. No approval confirmed; refresh before retrying.'});
    }
  });
}
module.exports={registerMembershipRegistryAdmin};
