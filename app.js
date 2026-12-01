const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const emptyState={locations:[],machines:[],readings:[],campaigns:[]};
let state={...emptyState}, modalType='',editId=null,timer, supabaseClient=null, currentUser=null, syncQueue=Promise.resolve(), lastCloudIds={locations:new Set(),machines:new Set(),readings:new Set(),campaigns:new Set()};
let campaignEditId=null;
const uuid=()=>crypto.randomUUID();
const configReady=()=>Boolean(window.SUPABASE_CONFIG?.url&&window.SUPABASE_CONFIG?.publishableKey&&!String(window.SUPABASE_CONFIG.url).includes('YOUR_PROJECT')&&!String(window.SUPABASE_CONFIG.publishableKey).includes('YOUR_PUBLISHABLE'));
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=n=>'NT$ '+Number(n||0).toLocaleString('en-US');const today=()=>{let d=new Date();return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`};
const loc=id=>state.locations.find(x=>x.id===id), machine=id=>state.machines.find(x=>x.id===id), activeM=()=>state.machines.filter(m=>m.active), rentTotal=()=>activeM().reduce((s,m)=>s+Number(m.rent||0),0);
function save(){
  syncQueue=syncQueue.then(()=>syncState()).then(()=>{toast('資料已安全同步至 Supabase')}).catch(err=>{console.error(err);toast('雲端同步失敗：'+(err.message||'請檢查設定與網路'),true)});
  return syncQueue;
}
function ensureOk(result){if(result?.error)throw result.error;return result?.data}
async function syncState(){
  if(!supabaseClient||!currentUser)throw new Error('尚未登入 Supabase');
  const owner_id=currentUser.id;
  const venues=state.locations.map(l=>({id:l.id,owner_id,name:l.name,address:l.address||'',note:l.note||'',is_active:l.active!==false}));
  if(venues.length) ensureOk(await supabaseClient.from('venues').upsert(venues));
  const machines=state.machines.map(m=>({id:m.id,owner_id,venue_id:m.locationId,machine_number:m.number,monthly_rent:Number(m.rent||0),coin_value:Number(m.coin||10),ordinary_unit_cost:Number(m.unitCost||0),initial_reading:Number(m.initialReading||0),is_active:m.active!==false}));
  if(machines.length) ensureOk(await supabaseClient.from('machines').upsert(machines));
  const readings=state.readings.map(r=>({id:r.id,owner_id,machine_id:r.machineId,reading_date:r.date,previous_reading:Number(r.previous||0),current_reading:Number(r.current||0),shipment_quantity:Number(r.quantity||0),coin_value_snapshot:Number(r.coin??10),ordinary_unit_cost_snapshot:Number(r.unitCost||0),revenue:Number(r.revenue||0),ordinary_goods_cost:Number(r.cost||0)}));
  if(readings.length) ensureOk(await supabaseClient.from('meter_readings').upsert(readings));
  const campaigns=state.campaigns.map(c=>({id:c.id,owner_id,machine_id:c.machineId,name:c.name,start_date:c.startDate,end_date:c.endDate||null,start_meter:Number(c.startReading||0),end_meter:c.endReading==null?null:Number(c.endReading),coin_value_snapshot:Number(c.coin??10),total_cost:Number(c.totalCost||0),campaign_revenue:c.campaignMeterRevenue==null?null:Number(c.campaignMeterRevenue),campaign_profit:c.campaignProfit==null?null:Number(c.campaignProfit),status:c.status==='ended'?'completed':'active'}));
  if(campaigns.length) ensureOk(await supabaseClient.from('special_campaigns').upsert(campaigns));
  const items=state.campaigns.flatMap(c=>(c.items||[]).map(i=>({id:i.id||uuid(),owner_id,campaign_id:c.id,item_name:i.name,unit_cost:Number(i.unitCost||0),quantity:Number(i.quantity||0)})));
  // Keep stable IDs in the in-memory state so repeat syncs are idempotent.
  for(const c of state.campaigns) for(const i of (c.items||[])) if(!i.id)i.id=items.find(x=>x.campaign_id===c.id&&x.item_name===i.name&&x.unit_cost===Number(i.unitCost||0)&&x.quantity===Number(i.quantity||0))?.id||uuid();
  const stableItems=state.campaigns.flatMap(c=>(c.items||[]).map(i=>({id:i.id,owner_id,campaign_id:c.id,item_name:i.name,unit_cost:Number(i.unitCost||0),quantity:Number(i.quantity||0)})));
  if(stableItems.length) ensureOk(await supabaseClient.from('special_campaign_items').upsert(stableItems));
  // Safety: only delete rows that were present in the last successful cloud load
  // and have since been explicitly removed from the in-memory state. Never issue
  // an owner-wide DELETE when a local list is empty or has not been loaded.
  const currentIds={
    locations:state.locations.map(x=>x.id),
    machines:state.machines.map(x=>x.id),
    readings:state.readings.map(x=>x.id),
    campaigns:state.campaigns.map(x=>x.id),
    campaignItems:stableItems.map(x=>x.id)
  };
  const deleteTargets=[
    ['special_campaign_items','campaignItems'],
    ['special_campaigns','campaigns'],
    ['meter_readings','readings'],
    ['machines','machines'],
    ['venues','locations']
  ];
  for(const [table,key] of deleteTargets){
    const baseline=lastCloudIds[key];
    // If no trusted baseline exists, skip deletion entirely.
    if(!(baseline instanceof Set)) continue;
    const keep=new Set(currentIds[key]||[]);
    const removed=[...baseline].filter(id=>!keep.has(id));
    if(!removed.length) continue;
    const res=await supabaseClient.from(table).delete().eq('owner_id',owner_id).in('id',removed);
    ensureOk(res);
  }
  // Refresh baseline only after all writes/deletes above succeeded.
  lastCloudIds={
    locations:new Set(currentIds.locations),
    machines:new Set(currentIds.machines),
    readings:new Set(currentIds.readings),
    campaigns:new Set(currentIds.campaigns),
    campaignItems:new Set(currentIds.campaignItems)
  };
}
async function loadCloudState(){
  const owner_id=currentUser.id;
  const [v,m,r,c,i]=await Promise.all([
    supabaseClient.from('venues').select('*').eq('owner_id',owner_id),
    supabaseClient.from('machines').select('*').eq('owner_id',owner_id),
    supabaseClient.from('meter_readings').select('*').eq('owner_id',owner_id),
    supabaseClient.from('special_campaigns').select('*').eq('owner_id',owner_id),
    supabaseClient.from('special_campaign_items').select('*').eq('owner_id',owner_id)
  ]);
  for(const x of [v,m,r,c,i])if(x.error)throw x.error;
  const venueRows=v.data||[], machineRows=m.data||[], readingRows=r.data||[], campaignRows=c.data||[], itemRows=i.data||[];
  const machineMap=new Map(machineRows.map(x=>[x.id,x]));
  const venueMap=new Map(venueRows.map(x=>[x.id,x]));
  state.locations=venueRows.map(x=>({id:x.id,name:x.name,address:x.address||'',note:x.note||'',active:x.is_active}));
  state.machines=machineRows.map(x=>({id:x.id,locationId:x.venue_id,number:x.machine_number,rent:Number(x.monthly_rent||0),coin:Number(x.coin_value||10),unitCost:Number(x.ordinary_unit_cost||0),initialReading:Number(x.initial_reading||0),active:x.is_active}));
  state.readings=readingRows.map(x=>{const m=machineMap.get(x.machine_id);return{id:x.id,createdAt:Date.parse(x.created_at||x.reading_date)||Date.now(),date:x.reading_date,locationId:m?.venue_id||'',machineId:x.machine_id,machineNumber:m?.machine_number||'',previous:Number(x.previous_reading||0),current:Number(x.current_reading||0),quantity:Number(x.shipment_quantity||0),coin:Number(x.coin_value_snapshot||10),unitCost:Number(x.ordinary_unit_cost_snapshot||0),cost:Number(x.ordinary_goods_cost||0),revenue:Number(x.revenue||0),profit:Number(x.revenue||0)-Number(x.ordinary_goods_cost||0)}});
  state.campaigns=campaignRows.map(x=>({id:x.id,name:x.name,machineId:x.machine_id,machineNumber:machineMap.get(x.machine_id)?.machine_number||'',startDate:x.start_date,endDate:x.end_date||'',startReading:Number(x.start_meter||0),endReading:x.end_meter==null?null:Number(x.end_meter),coin:Number(x.coin_value_snapshot||10),items:itemRows.filter(i=>i.campaign_id===x.id).map(i=>({id:i.id,name:i.item_name,unitCost:Number(i.unit_cost||0),quantity:Number(i.quantity||0)})),totalCost:Number(x.total_cost||0),status:x.status==='completed'?'ended':'active',campaignMeterRevenue:x.campaign_revenue==null?null:Number(x.campaign_revenue),campaignProfit:x.campaign_profit==null?null:Number(x.campaign_profit),createdAt:Date.parse(x.created_at||x.start_date)||Date.now()}));
  // Record the exact cloud snapshot. These IDs are the only rows syncState may delete later.
  lastCloudIds={
    locations:new Set(venueRows.map(x=>x.id)),
    machines:new Set(machineRows.map(x=>x.id)),
    readings:new Set(readingRows.map(x=>x.id)),
    campaigns:new Set(campaignRows.map(x=>x.id)),
    campaignItems:new Set(itemRows.map(x=>x.id))
  };
}

async function loadAccountProfile(){
  if(!supabaseClient||!currentUser) throw new Error('尚未登入 Supabase');
  const {data,error}=await supabaseClient.from('profiles').select('id,email,role,status').eq('id',currentUser.id).maybeSingle();
  if(error) throw new Error('無法確認帳號權限：'+error.message);
  if(!data) throw new Error('此帳號尚未建立平台資料，請聯絡平台管理員。');
  if(data.status!=='active') throw new Error(data.status==='suspended'?'此帳號已停用，請聯絡平台管理員。':'此帳號尚未啟用，請等待平台管理員核准。');
  window.CLAW_ACCOUNT_PROFILE=data;
  return data;
}

function showAuth(message=''){
  document.body.classList.remove('authenticated');
  const panel=$('#authPanel'); if(panel)panel.classList.remove('hidden');
  const status=$('#authStatus');if(status)status.textContent=message;
}
function authView(view='login'){
  const formByView={login:'loginForm',signup:'signupForm',forgot:'forgotForm',reset:'resetForm'};
  const targetId=formByView[view]||'loginForm';
  ['loginForm','signupForm','forgotForm','resetForm'].forEach(id=>$('#'+id)?.classList.toggle('hidden',id!==targetId));
  $('#authActions')?.classList.toggle('hidden',view!=='login');
  if(view==='login')$('#loginEmail')?.focus();
}
function authRedirectUrl(){return window.location.origin+window.location.pathname;}
function showAccount(){
 const p=window.CLAW_ACCOUNT_PROFILE||{};
 $('#accountDetails').innerHTML=`<div class="account-row"><span>電子郵件</span><b>${esc(currentUser?.email||'')}</b></div><div class="account-row"><span>帳戶角色</span><b>${p.role==='admin'?'平台管理員':'客戶'}</b></div><div class="account-row"><span>帳戶狀態</span><b>${p.status==='active'?'已啟用':esc(p.status||'未知')}</b></div><div class="account-row"><span>帳戶建立日期</span><b>${currentUser?.created_at?new Date(currentUser.created_at).toLocaleDateString('zh-TW'):'—'}</b></div>`;
 $('#passwordError').classList.add('hidden');$('#changePasswordForm').reset();$('#accountBackdrop').classList.remove('hidden');
}
function showApp(){
  document.body.classList.add('authenticated');
  const adminNav=$('#customerAdminNav'); if(adminNav) adminNav.classList.toggle('hidden', window.CLAW_ACCOUNT_PROFILE?.role!=='admin'); const scratchNav=$('#scratchAdminLink'); if(scratchNav) scratchNav.classList.toggle('hidden', window.CLAW_ACCOUNT_PROFILE?.role!=='admin'); const freeChoiceNav=$('#freeChoiceAdminLink'); if(freeChoiceNav) freeChoiceNav.classList.toggle('hidden', window.CLAW_ACCOUNT_PROFILE?.role!=='admin');
  const panel=$('#authPanel');if(panel)panel.classList.add('hidden');
  const badge=$('#signedInEmail');if(badge)badge.textContent=currentUser?.email||'已登入';
}
async function initializeSupabase(){
  if(!configReady()){showAuth('請先在 config.js 填入 Supabase Project URL 與 Publishable Key。');$('#loginForm').classList.add('hidden');$('#configHelp').classList.remove('hidden');return;}
  authView('login');$('#loginForm').classList.remove('hidden');$('#authActions').classList.remove('hidden');$('#configHelp').classList.add('hidden');
  supabaseClient=window.supabase.createClient(window.SUPABASE_CONFIG.url,window.SUPABASE_CONFIG.publishableKey);
  const {data,error}=await supabaseClient.auth.getSession();
  if(error){showAuth('無法讀取登入狀態：'+error.message);return;}
  if(data.session){currentUser=data.session.user;try{await loadAccountProfile();await loadCloudState();showApp();renderAll()}catch(err){await supabaseClient.auth.signOut();currentUser=null;showAuth(err.message);return;}}
  else showAuth('請使用已建立的管理員帳號登入。');
  // SIGNED_IN is validated by the login form handler below. Do not validate/sign out
  // again here: doing so races the login handler and overwrites the approval message.
  supabaseClient.auth.onAuthStateChange((event,session)=>{
    if(event==='PASSWORD_RECOVERY'){
      showAuth('請設定新的登入密碼。');
      authView('reset');
      return;
    }
    if(event==='SIGNED_OUT'){
      currentUser=null;
      state={...emptyState};
      // The initiating action (login rejection or manual logout) sets the final message.
      // Do not overwrite it here with a generic signed-out message.
      authView('login');
    }
  });
}
function toast(t,bad=false){let el=$('#toast');if(!el)return;el.textContent=t;el.classList.toggle('bad',bad);el.classList.remove('hidden');clearTimeout(timer);timer=setTimeout(()=>el.classList.add('hidden'),2800)}
function page(p){if(p==='customers')loadCustomers();if(p==='customers'&&window.CLAW_ACCOUNT_PROFILE?.role!=='admin'){toast('只有平台管理員可以使用客戶管理。',true);p='dashboard'}if(p!=='campaigns'&&$('#campaignFormPanel'))$('#campaignFormPanel').classList.add('hidden');$$('.page').forEach(x=>x.classList.toggle('active',x.id==='page-'+p));$$('.nav').forEach(x=>x.classList.toggle('active',x.dataset.page===p));$('#crumb').textContent=$(`[data-page="${p}"]`)?.textContent.trim().replace(/^\S+\s*/,'')||'營運總覽';$('#sidebar').classList.remove('open');renderAll();window.scrollTo({top:0,behavior:'smooth'})}
function periodRange(date=new Date()){let d;if(date instanceof Date){d=new Date(date.getFullYear(),date.getMonth(),date.getDate(),12,0,0)}else{d=new Date(String(date)+'T12:00:00')}let start=new Date(d.getFullYear(),d.getMonth(),10);if(d.getDate()<10)start=new Date(d.getFullYear(),d.getMonth()-1,10);let end=new Date(start.getFullYear(),start.getMonth()+1,10);const fmt=x=>`${x.getFullYear()}-${String(x.getMonth()+1).padStart(2,'0')}-${String(x.getDate()).padStart(2,'0')}`;return {start:fmt(start),end:fmt(end)}}
function dateMinusOne(iso){let d=new Date(iso+'T12:00:00');d.setDate(d.getDate()-1);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`}
function fmtShort(iso){let [y,m,d]=iso.split('-');return `${Number(m)}/${Number(d)}`}
function periodLabel(p=periodRange()){return `${fmtShort(p.start)} – ${fmtShort(dateMinusOne(p.end))}`}
function updatePeriodLabel(){const el=document.querySelector('.period');if(el)el.innerHTML=`<i></i> 本期：${periodLabel()}`}
function inCurrentPeriod(r){let p=periodRange();return r.date>=p.start&&r.date<p.end}
function campaignCostForPeriod(){let p=periodRange();return state.campaigns.filter(c=>c.startDate>=p.start&&c.startDate<p.end).reduce((s,c)=>s+Number(c.totalCost||0),0)}
function totals(readings=state.readings.filter(inCurrentPeriod)){return readings.reduce((a,r)=>{a.revenue+=Number(r.revenue||0);a.cost+=Number(r.cost||0);a.profit+=Number(r.profit||0);return a},{revenue:0,cost:0,profit:0})}
function renderDashboard(){let ms=activeM(),t=totals(),campaignCost=campaignCostForPeriod();$('#locCount').textContent=state.locations.filter(l=>l.active).length;$('#macCount').textContent=ms.length;$('#dashReadingCount').textContent=state.readings.filter(inCurrentPeriod).length;$('#dashRent').textContent=money(rentTotal());$('#rentLabel').textContent=rentTotal().toLocaleString('en-US');$('#dashRevenue').textContent=money(t.revenue);$('#dashCost').textContent=money(t.cost);$('#dashProfit').textContent=money(t.revenue-t.cost-campaignCost-rentTotal());$('#dashProfitStructure').textContent=money(t.revenue-t.cost-campaignCost-rentTotal());$('#barRevenue').textContent=t.revenue.toLocaleString('en-US');$('#barCost').textContent=t.cost.toLocaleString('en-US');if($('#barCampaignCost'))$('#barCampaignCost').textContent=campaignCost.toLocaleString('en-US');const scale=Math.max(t.revenue,t.cost,campaignCost,rentTotal(),1);[['barRevenueWidth',t.revenue],['barCostWidth',t.cost],['barCampaignWidth',campaignCost],['barRentWidth',rentTotal()]].forEach(([id,v])=>{let el=$('#'+id);if(el)el.style.width=(Math.max(0,v)/scale*100)+'%'});$('#dashRows').innerHTML=ms.slice(0,6).map(m=>`<tr><td><div class="machine"><span class="glyph">▣</span><div><strong>${esc(loc(m.locationId)?.name||'未指定')}・${esc(m.number)} 號</strong><small>每格 ${money(m.coin)}</small></div></div></td><td class="money">${money(m.rent)}</td><td><span class="status">營運中</span></td></tr>`).join('')||'<tr><td colspan="3">尚未建立機台資料</td></tr>';let byMachine=ms.map(m=>({m,profit:state.readings.filter(r=>r.machineId===m.id&&inCurrentPeriod(r)).reduce((s,r)=>s+(Number(r.revenue||0)-Number(r.cost??(Number(r.quantity||0)*Number(r.unitCost||0)))),0)})).sort((a,b)=>b.profit-a.profit).filter(x=>x.profit!==0).slice(0,5);$('#rankingRows').innerHTML=byMachine.map((x,i)=>`<div>${['🥇','🥈','🥉'][i]||'•'} <span>${esc(loc(x.m.locationId)?.name||'')}・${esc(x.m.number)} 號 <i><em style="width:${Math.max(4,Math.min(100,x.profit/Math.max(1,byMachine[0]?.profit)*100))}%"></em></i></span><b>${money(x.profit)}</b></div>`).join('')||'<p class="muted">新增抄表紀錄後，這裡會顯示機台營利排行。</p>'}
function renderLocations(){let q=($('#locSearch')?.value||'').toLowerCase().trim(),arr=state.locations.filter(l=>(l.name+' '+l.address).toLowerCase().includes(q));$('#locTotal').textContent=`共 ${arr.length} 個場地` ;$('#locationsTable').innerHTML=arr.map(l=>{let ms=state.machines.filter(m=>m.locationId===l.id),r=ms.reduce((s,m)=>s+Number(m.rent||0),0);return `<tr><td><div class="machine"><span class="glyph">⌂</span><div><strong>${esc(l.name)}</strong><small>${esc(l.note||'場地資料')}</small></div></div></td><td>${esc(l.address||'—')}</td><td>${ms.length} 台</td><td class="money">${money(r)}</td><td><span class="status ${l.active?'':'off'}">${l.active?'營運中':'已停用'}</span></td><td><button class="action" data-edit-l="${l.id}">編輯</button><button class="action" data-toggle-l="${l.id}">${l.active?'停用':'啟用'}</button></td></tr>`}).join('');$('#locEmpty').classList.toggle('hidden',arr.length>0)}
function renderMachines(){let q=($('#macSearch')?.value||'').toLowerCase().trim(),filter=$('#macFilter').value;$('#macFilter').innerHTML='<option value="">所有場地</option>'+state.locations.map(l=>`<option value="${l.id}">${esc(l.name)}</option>`).join('');$('#macFilter').value=filter;let arr=state.machines.filter(m=>(!filter||m.locationId===filter)&&(`${m.number} ${loc(m.locationId)?.name||''}`).toLowerCase().includes(q));$('#macTotal').textContent=`共 ${arr.length} 台機台`;$('#machinesTable').innerHTML=arr.map(m=>`<tr><td><div class="machine"><span class="glyph">▣</span><div><strong>${esc(m.number)} 號機台</strong><small>機台編號：${esc(m.id)}</small></div></div></td><td>${esc(loc(m.locationId)?.name||'場地已不存在')}</td><td class="money">${money(m.rent)} <small>／月</small></td><td>${money(m.coin)}</td><td>${Number(m.initialReading||0).toLocaleString('en-US')}</td><td><span class="status ${m.active?'':'off'}">${m.active?'營運中':'已停用'}</span></td><td><button class="action" data-edit-m="${m.id}">編輯</button><button class="action" data-toggle-m="${m.id}">${m.active?'停用':'啟用'}</button></td></tr>`).join('');$('#macEmpty').classList.toggle('hidden',arr.length>0)}
function renderProfit(){
 const p=periodRange(), readings=state.readings.filter(inCurrentPeriod), t=totals(readings), campaignCost=campaignCostForPeriod(), rent=rentTotal(), net=t.revenue-t.cost-campaignCost-rent;
 $('#profitRent').textContent=money(rent);$('#profitRevenue').textContent=money(t.revenue);$('#profitGoodsCost').textContent=money(t.cost);$('#profitCampaignCost').textContent=money(campaignCost);$('#profitNet').textContent=money(net);$('#profitReadingCount').textContent=`${readings.length} 筆抄表`;$('#profitMargin').textContent=`營利率 ${t.revenue?((net/t.revenue)*100).toFixed(1):'0.0'}%`;
 const costs=[['一般商品成本',t.cost,'goods'],['特殊活動成本',campaignCost,'campaign'],['機台租金',rent,'rent']];const scale=Math.max(t.revenue,...costs.map(x=>x[1]),1);
 $('#profitBars').innerHTML=[['投幣營收',t.revenue,'income'],...costs].map(([label,value,kind])=>`<div class="analysis-bar-row"><div><span>${label}</span><strong>${money(value)}</strong></div><div class="analysis-bar-track"><i class="${kind}" style="width:${Math.max(0,Number(value))/scale*100}%"></i></div><small>佔營收 ${t.revenue?(Number(value)/t.revenue*100).toFixed(1):'0.0'}%</small></div>`).join('');
 const daily={};readings.forEach(r=>{daily[r.date]=(daily[r.date]||0)+Number(r.revenue||0)});const days=Object.entries(daily).sort((a,b)=>a[0].localeCompare(b[0])).slice(-14),maxDaily=Math.max(1,...days.map(x=>x[1]));
 $('#profitTrend').innerHTML=days.length?days.map(([date,value])=>`<div class="trend-item"><span>${esc(date.slice(5).replace('-','/'))}</span><div class="trend-track"><i style="width:${Math.max(1,value/maxDaily*100)}%"></i></div><strong>${money(value)}</strong></div>`).join(''):'<p class="empty">本期尚無抄表紀錄，新增紀錄後會顯示每日營收趨勢。</p>';
 const rows=state.machines.map(m=>{const rr=readings.filter(r=>r.machineId===m.id),revenue=rr.reduce((s,r)=>s+Number(r.revenue||0),0),goods=rr.reduce((s,r)=>s+Number(r.cost??(Number(r.quantity||0)*Number(r.unitCost||0))),0),qty=rr.reduce((s,r)=>s+Number(r.quantity||0),0),cc=state.campaigns.filter(c=>c.machineId===m.id&&c.startDate>=p.start&&c.startDate<p.end).reduce((s,c)=>s+Number(c.totalCost||0),0),machineNet=revenue-goods-cc-(m.active?Number(m.rent||0):0);return {m,rr:rr.length,revenue,goods,qty,cc,rent:Number(m.rent||0),net:machineNet,margin:revenue?machineNet/revenue*100:0}}).sort((a,b)=>b.net-a.net);
 $('#profitMachineTable').innerHTML=rows.map(x=>`<tr><td><strong>${esc(loc(x.m.locationId)?.name||'—')}・${esc(x.m.number)} 號</strong></td><td>${x.rr}</td><td class="money">${money(x.revenue)}</td><td>${x.qty.toLocaleString('en-US')}</td><td>${money(x.goods)}</td><td>${money(x.cc)}</td><td>${money(x.rent)}</td><td class="money"><strong>${money(x.net)}</strong></td><td>${x.margin.toFixed(1)}%</td></tr>`).join('');$('#profitMachineEmpty').classList.toggle('hidden',rows.length>0);
 $('#profitTable').innerHTML=state.machines.map(m=>`<tr><td>${esc(loc(m.locationId)?.name||'—')}</td><td>${esc(m.number)} 號</td><td class="money">${money(m.rent)}</td><td>${money(m.coin)}</td><td>${Number(m.initialReading||0).toLocaleString('en-US')}</td><td><span class="status ${m.active?'':'off'}">${m.active?'營運中':'已停用'}</span></td></tr>`).join('')
}
function renderReadings(){
 const notice=$('#readingSetupNotice');
 if(notice){
   const needLocation=state.locations.length===0,needMachine=!needLocation&&state.machines.length===0;
   notice.classList.toggle('hidden',!needLocation&&!needMachine);
   if(needLocation){$('#readingSetupTitle').textContent='請先新增場地';$('#readingSetupText').textContent='建立場地後，才能在該場地底下新增機台，再開始記錄抄表數值與出貨數量。';$('#readingSetupGo').textContent='前往場地管理';$('#readingSetupGo').dataset.goto='locations';}
   else if(needMachine){$('#readingSetupTitle').textContent='請先新增機台';$('#readingSetupText').textContent='目前已有場地，但還沒有機台。新增機台時請設定每格投幣金額與每件商品成本，系統才能正確計算營利。';$('#readingSetupGo').textContent='前往機台管理';$('#readingSetupGo').dataset.goto='machines';}
 }
 let old=$('#readingLoc').value;$('#readingLoc').innerHTML=state.locations.map(l=>`<option value="${l.id}">${esc(l.name)}</option>`).join('')||'<option value="">請先建立場地</option>';if(state.locations.some(l=>l.id===old))$('#readingLoc').value=old;renderReadingMachines();updateReadingPreview();let arr=[...state.readings].sort((a,b)=>b.date.localeCompare(a.date)||b.createdAt-a.createdAt);$('#readingTotal').textContent=`${arr.length} 筆紀錄` ;$('#readingsTable').innerHTML=arr.map(r=>`<tr><td>${esc(r.date)}</td><td>${esc(loc(r.locationId)?.name||'場地')}・${esc(r.machineNumber)} 號</td><td>${Number(r.previous).toLocaleString('en-US')}</td><td>${Number(r.current).toLocaleString('en-US')}</td><td>${Number(r.quantity).toLocaleString('en-US')}</td><td>${money(r.unitCost)}</td><td>${money(r.cost)}</td><td class="money">${money(r.revenue)}</td><td class="money"><strong>${money(r.profit)}</strong></td></tr>`).join('');$('#readingsEmpty').classList.toggle('hidden',arr.length>0)}
function renderReadingMachines(){let id=$('#readingLoc').value,old=$('#readingMac').value;$('#readingMac').innerHTML=state.machines.filter(m=>m.locationId===id).map(m=>`<option value="${m.id}">${esc(m.number)} 號機台</option>`).join('')||'<option value="">此場地尚無機台</option>';if(state.machines.some(m=>m.id===old&&m.locationId===id))$('#readingMac').value=old;let prev=latestReading($('#readingMac').value,$('#readingDate').value),costInput=$('#readingUnitCost');if(costInput)costInput.value=prev?Number(prev.unitCost||0):Number(machine($('#readingMac').value)?.unitCost||0);updateReadingPreview()}
function latestReading(machineId,date=null){
  // Include readings on the selected date so multiple readings per machine per day chain correctly.
  return state.readings
    .filter(r=>r.machineId===machineId&&(!date||r.date<=date))
    .sort((a,b)=>b.date.localeCompare(a.date)||Number(b.createdAt||0)-Number(a.createdAt||0))[0];
}
function updateReadingPreview(){
 const m=machine($('#readingMac')?.value),date=$('#readingDate')?.value||today();
 const prev=latestReading(m?.id,date),currentRaw=$('#readingCurrent')?.value,qtyRaw=$('#readingQty')?.value;
 const current=currentRaw===''||currentRaw==null?0:Number(currentRaw),qty=qtyRaw===''||qtyRaw==null?0:Number(qtyRaw);
 const coin=Number(m?.coin||0),unitCost=Math.max(0,Number($('#readingUnitCost')?.value||0)),baseline=$('#readingPrevious');
 if(baseline){
   if(prev){baseline.value=prev.current;baseline.readOnly=true}
   else if(m){baseline.value=Number(m.initialReading||0);baseline.readOnly=true}
   else {baseline.value='0';baseline.readOnly=true;}
 }
 const previous=Number(prev?.current??m?.initialReading??baseline?.value??0),delta=current-previous;
 const revenue=Math.max(0,delta)*coin,cost=qty*unitCost,profit=revenue-cost;
 if($('#readingCoin'))$('#readingCoin').value=coin;
 $('#readingRevenue').textContent=money(revenue);
 $('#readingCost').textContent=money(cost);
 $('#readingProfit').textContent=money(profit);
 let err='';
 if(m&&current<previous)err='目前讀數小於上次讀數，請確認是否輸入錯誤或機台歸零。';
 // Multiple readings on the same date are allowed; only prevent inserting before a later calendar date.
 if(m&&state.readings.some(r=>r.machineId===m.id&&r.date>date))err='請依照時間順序新增抄表紀錄；這台機器已有較晚日期的紀錄。';
 $('#readingError').textContent=err;
 $('#readingError').classList.toggle('hidden',!err);
 $('#saveReading').disabled=!m||!date||!!err||current<0||qty<0||previous<0||!Number.isInteger(current)||!Number.isInteger(qty);
}
function renderCampaigns(){
 const select=$('#campaignMachine');if(!select)return;const old=select.value;
 select.innerHTML=state.machines.filter(m=>m.active).map(m=>`<option value="${m.id}">${esc(loc(m.locationId)?.name||'場地')}・${esc(m.number)} 號</option>`).join('')||'<option value="">請先建立營運中機台</option>';
 if(state.machines.some(m=>m.id===old&&m.active))select.value=old;
 const rows=state.campaigns.slice().sort((a,b)=>b.startDate.localeCompare(a.startDate));
 $('#campaignTotal').textContent=`${rows.length} 筆活動`;
 $('#campaignHistoryCount').textContent=rows.length;
 $('#campaignActiveCount').textContent=rows.filter(c=>c.status!=='ended').length;
 $('#campaignPeriodCost').textContent=money(campaignCostForPeriod());
 $('#campaignTable').innerHTML=rows.map(c=>{let m=machine(c.machineId);return `<tr><td><strong>${esc(c.name)}</strong></td><td>${esc(loc(m?.locationId)?.name||'—')}・${esc(m?.number||c.machineNumber||'—')} 號</td><td>${esc(c.startDate)}<br><small>讀數：${Number(c.startReading||0).toLocaleString('en-US')}</small></td><td>${c.status==='ended'?`${esc(c.endDate||'—')}<br><small>讀數：${Number(c.endReading||0).toLocaleString('en-US')}</small>`:'尚未結束'}</td><td>${(c.items||[]).map(i=>`${esc(i.name)} × ${i.quantity}`).join('<br>')||'—'}</td><td class="money"><strong>${money(c.totalCost)}</strong></td><td class="money">${c.status==='ended'?money(c.campaignMeterRevenue||0):'—'}</td><td class="money"><strong>${c.status==='ended'?money(c.campaignProfit??((c.campaignMeterRevenue||0)-(c.totalCost||0))):'—'}</strong></td><td><span class="status ${c.status==='ended'?'off':''}">${c.status==='ended'?'已結束':'進行中'}</span></td><td><button class="action" data-edit-c="${c.id}">編輯</button> ${c.status==='ended'?'—':`<button class="action" data-end-c="${c.id}">結束活動</button>`} <button class="action" data-delete-c="${c.id}">刪除</button></td></tr>`}).join('');
 $('#campaignEmpty').classList.toggle('hidden',rows.length>0);
}
function updateCampaignPreview(){let rows=$$('#campaignItems .campaign-item'),sum=0;rows.forEach(row=>{sum+=Math.max(0,Number(row.querySelector('[name="itemCost"]').value||0))*Math.max(0,Number(row.querySelector('[name="itemQty"]').value||0))});$('#campaignCostPreview').textContent=money(sum);$('#campaignItemCount').textContent=rows.length}
function addCampaignItem(name='',cost=0,qty=1,itemId=null){let row=document.createElement('div');row.className='campaign-item';if(itemId)row.dataset.itemId=itemId;row.innerHTML=`<label>商品／獎品名稱<input name="itemName" required maxlength="80" placeholder="例如：限定公仔" value="${esc(name)}"></label><label>每件成本（NT$）<input name="itemCost" type="number" min="0" step="1" required value="${cost}"></label><label>數量<input name="itemQty" type="number" min="1" step="1" required value="${qty}"></label><button type="button" class="action remove-campaign-item">移除</button>`;$('#campaignItems').append(row);row.addEventListener('input',updateCampaignPreview);row.querySelector('.remove-campaign-item').onclick=()=>{row.remove();updateCampaignPreview()};updateCampaignPreview()}
function openCampaignForm(campaignId=null){
 const existing=campaignId?state.campaigns.find(c=>c.id===campaignId):null;
 if(!existing&&!state.machines.some(m=>m.active)){toast('請先建立營運中的機台。',true);page('machines');return}
 campaignEditId=existing?.id||null;
 $('#campaignFormPanel').classList.remove('hidden');
 $('#campaignFormPanel').querySelector('h2').textContent=existing?'編輯特殊活動':'新增特殊活動';
 $('#campaignFormPanel').querySelector('.panelhead p').textContent=existing?'可修改活動日期、起始／結束讀數及獎品內容；成本會即時重算。':'填寫活動基本資料及獎品項目，儲存後會加入歷史紀錄。';
 $('#campaignForm').querySelector('[type="submit"]').textContent=existing?'儲存活動修改':'儲存特殊活動';
 $('#campaignName').value=existing?.name||'';
 $('#campaignStartDate').value=existing?.startDate||today();
 $('#campaignStartReading').value=existing?.startReading??'';
 const machineSelect=$('#campaignMachine');
 const allowed=state.machines.filter(m=>m.active||m.id===existing?.machineId);
 machineSelect.innerHTML=allowed.map(m=>`<option value="${m.id}">${esc(loc(m.locationId)?.name||'場地')}・${esc(m.number)} 號${m.active?'':'（已停用）'}</option>`).join('')||'<option value="">請先建立營運中機台</option>';
 if(existing)machineSelect.value=existing.machineId;
 $('#campaignItems').innerHTML='';
 if(existing?.items?.length)existing.items.forEach(i=>addCampaignItem(i.name,i.unitCost,i.quantity,i.id));
 else addCampaignItem();
 $('#campaignItems').querySelectorAll('.campaign-item').forEach((row,index)=>{if(existing?.items?.[index]?.id)row.dataset.itemId=existing.items[index].id});
 updateCampaignPreview();
 $('#campaignFormPanel').scrollIntoView({behavior:'smooth',block:'start'});
}
function endCampaign(id){let c=state.campaigns.find(x=>x.id===id);if(!c)return;let m=machine(c.machineId);let last=latestReading(m?.id,today());let value=prompt(`請輸入「${c.name}」的活動結束讀數。\n活動開始讀數：${c.startReading}\n計算方式：(結束讀數 − 開始讀數) × 每格投幣金額 − 活動商品成本。`,String(last?.current??m?.initialReading??''));if(value===null)return;let reading=Number(value);if(!Number.isInteger(reading)||reading<Number(c.startReading))return toast('結束讀數需為有效整數，且不可小於活動起始讀數。',true);c.endDate=today();c.endReading=reading;c.status='ended';c.campaignMeterRevenue=(reading-Number(c.startReading))*Number(c.coin??m?.coin??10);c.campaignProfit=c.campaignMeterRevenue-Number(c.totalCost||0);save();renderAll();toast(`活動已結束｜活動營收 ${money(c.campaignMeterRevenue)}｜活動營利 ${money(c.campaignProfit)}`)}

function renderHistory(){
  const fromEl=$('#historyStart'),toEl=$('#historyEnd');
  if(!fromEl||!toEl)return;
  const from=fromEl.value,to=toEl.value;
  const invalid=!!from&&!!to&&from>to;
  $('#historyDateError').classList.toggle('hidden',!invalid);
  if(invalid){
    $('#historySummary').innerHTML='';
    $('#historyReadingsTable').innerHTML='';
    $('#historyCampaignsTable').innerHTML='';
    $('#historyReadingsEmpty').classList.remove('hidden');
    $('#historyCampaignsEmpty').classList.remove('hidden');
    return;
  }
  const inRange=d=>(!from||d>=from)&&(!to||d<=to);
  const readings=state.readings.filter(r=>inRange(r.date)).slice().sort((a,b)=>b.date.localeCompare(a.date)||Number(b.createdAt||0)-Number(a.createdAt||0));
  const campaigns=state.campaigns.filter(c=>inRange(c.startDate)||Boolean(c.endDate&&inRange(c.endDate))).slice().sort((a,b)=>b.startDate.localeCompare(a.startDate));
  const revenue=readings.reduce((s,r)=>s+Number(r.revenue||0),0);
  const goodsCost=readings.reduce((s,r)=>s+Number(r.cost||0),0);
  const campaignCost=campaigns.reduce((s,c)=>s+Number(c.totalCost||0),0);
  const intervalProfit=revenue-goodsCost-campaignCost;
  $('#historySummary').innerHTML=`
    <article class="stat"><span>查詢區間投幣營收</span><strong>${money(revenue)}</strong><small>${readings.length} 筆抄表紀錄</small></article>
    <article class="stat"><span>一般商品成本</span><strong>${money(goodsCost)}</strong><small>依查詢區間內抄表紀錄</small></article>
    <article class="stat"><span>特殊活動成本</span><strong>${money(campaignCost)}</strong><small>${campaigns.length} 筆活動相關紀錄</small></article>
    <article class="stat hero"><span>區間估算營利</span><strong>${money(intervalProfit)}</strong><small>營收－一般商品成本－活動成本；未扣歷史租金</small></article>`;
  $('#historyRangeLabel').textContent=`查詢期間：${from||'不限起日'} ～ ${to||'不限迄日'}`;
  $('#historyReadingsCount').textContent=`${readings.length} 筆紀錄`;
  $('#historyReadingsTable').innerHTML=readings.map(r=>`<tr><td>${esc(r.date)}</td><td>${esc(loc(r.locationId)?.name||'場地')}・${esc(r.machineNumber||machine(r.machineId)?.number||'—')} 號</td><td>${Number(r.previous||0).toLocaleString('en-US')}</td><td>${Number(r.current||0).toLocaleString('en-US')}</td><td>${Number(r.quantity||0).toLocaleString('en-US')}</td><td>${money(r.unitCost)}</td><td class="money">${money(r.revenue)}</td><td>${money(r.cost)}</td><td class="money"><strong>${money(r.profit??(Number(r.revenue||0)-Number(r.cost||0)))}</strong></td></tr>`).join('');
  $('#historyReadingsEmpty').classList.toggle('hidden',readings.length>0);
  $('#historyCampaignsCount').textContent=`${campaigns.length} 筆活動`;
  $('#historyCampaignsTable').innerHTML=campaigns.map(c=>`<tr><td>${esc(c.name)}</td><td>${esc(loc(machine(c.machineId)?.locationId)?.name||'—')}・${esc(machine(c.machineId)?.number||c.machineNumber||'—')} 號</td><td>${esc(c.startDate||'—')}</td><td>${esc(c.endDate||'進行中')}</td><td class="money">${money(c.totalCost)}</td><td class="money">${c.status==='ended'?money(c.campaignMeterRevenue||0):'—'}</td><td class="money">${c.status==='ended'?money(c.campaignProfit??(Number(c.campaignMeterRevenue||0)-Number(c.totalCost||0))):'—'}</td><td><span class="status ${c.status==='ended'?'off':''}">${c.status==='ended'?'已結束':'進行中'}</span></td></tr>`).join('');
  $('#historyCampaignsEmpty').classList.toggle('hidden',campaigns.length>0);
}
function setDefaultHistoryRange(){
  const p=periodRange();
  // Default to the most recently completed operating period.
  const end=p.start;
  const endDate=new Date(end+'T12:00:00');
  endDate.setDate(endDate.getDate()-1);
  const endIso=`${endDate.getFullYear()}-${String(endDate.getMonth()+1).padStart(2,'0')}-${String(endDate.getDate()).padStart(2,'0')}`;
  const startDate=new Date(end+'T12:00:00');
  startDate.setMonth(startDate.getMonth()-1);
  const startIso=`${startDate.getFullYear()}-${String(startDate.getMonth()+1).padStart(2,'0')}-10`;
  $('#historyStart').value=startIso;
  $('#historyEnd').value=endIso;
}

function renderAll(){updatePeriodLabel();renderDashboard();renderLocations();renderMachines();renderProfit();renderReadings();renderCampaigns();renderHistory()}
function openModal(type,id=null){modalType=type;editId=id;let obj=type==='l'?state.locations.find(x=>x.id===id):state.machines.find(x=>x.id===id);$('#error').classList.add('hidden');$('#modalEyebrow').textContent=type==='l'?'LOCATION MASTER':'MACHINE MASTER';$('#modalTitle').textContent=(id?'編輯':'新增')+(type==='l'?'場地':'機台');if(type==='l')$('#fields').innerHTML=`<label>場地名稱<input name="name" required maxlength="50" placeholder="例如：三民路" value="${esc(obj?.name||'')}"></label><label>場地地址（選填）<input name="address" maxlength="120" placeholder="輸入地址" value="${esc(obj?.address||'')}"></label><label>備註（選填）<textarea name="note" rows="2" placeholder="輸入備註">${esc(obj?.note||'')}</textarea></label><label>營運狀態<select name="active"><option value="true" ${obj?.active!==false?'selected':''}>營運中</option><option value="false" ${obj?.active===false?'selected':''}>已停用</option></select></label>`;else $('#fields').innerHTML=`<label>所屬場地<select name="locationId" required>${state.locations.map(l=>`<option value="${l.id}" ${obj?.locationId===l.id?'selected':''}>${esc(l.name)}${l.active?'':'（已停用）'}</option>`).join('')}</select></label><label>機台台號<input name="number" required maxlength="20" placeholder="例如：11" value="${esc(obj?.number||'')}"><small>台號只需在同一場地內唯一；不同場地可使用相同台號。</small></label><label>每月租金（NT$）<input name="rent" type="number" min="0" step="1" required value="${obj?.rent??0}"></label><label>每格投幣金額（NT$）<input name="coin" type="number" min="1" step="1" required value="${obj?.coin??10}"><small>預設每格 NT$10，可依機台個別調整。</small></label><label>接手時目前投幣讀數<input name="initialReading" type="number" min="0" step="1" required value="${obj?.initialReading??0}"><small>填寫租賃交接時機台上的累積讀數，例如 181540。第一次抄表會用這個數值當起點，不會把接手前的營收算進來。</small></label><label>營運狀態<select name="active"><option value="true" ${obj?.active!==false?'selected':''}>營運中</option><option value="false" ${obj?.active===false?'selected':''}>已停用</option></select></label>`;$('#backdrop').classList.remove('hidden')}
function closeModal(){$('#backdrop').classList.add('hidden')}function fail(t){$('#error').textContent=t;$('#error').classList.remove('hidden')}
$('#entityForm').addEventListener('submit',e=>{e.preventDefault();let d=Object.fromEntries(new FormData(e.currentTarget).entries());if(modalType==='l'){let name=d.name.trim();if(!name)return fail('請輸入場地名稱。');if(state.locations.some(l=>l.id!==editId&&l.name.toLowerCase()===name.toLowerCase()))return fail('已有同名場地，請確認是否重複建立。');let obj={id:editId||uuid(),name,address:d.address.trim(),note:d.note.trim(),active:d.active==='true'};if(editId)state.locations=state.locations.map(x=>x.id===editId?obj:x);else state.locations.push(obj)}else{if(!d.locationId)return fail('請先建立場地，再新增機台。');let number=d.number.trim();if(state.machines.some(m=>m.id!==editId&&m.locationId===d.locationId&&m.number.toLowerCase()===number.toLowerCase()))return fail('這個場地已有相同台號。');let obj={id:editId||uuid(),locationId:d.locationId,number,rent:Number(d.rent||0),coin:Number(d.coin||10),initialReading:Number(d.initialReading||0),unitCost:Number(state.machines.find(x=>x.id===editId)?.unitCost||0),active:d.active==='true'};if(editId)state.machines=state.machines.map(x=>x.id===editId?obj:x);else state.machines.push(obj)}save();closeModal();renderAll();toast((editId?'已更新':'已新增')+(modalType==='l'?'場地資料':'機台資料'))});
async function loadCustomers(){
 const msg=$('#customerAdminMessage'), body=$('#customersTable');
 if(window.CLAW_ACCOUNT_PROFILE?.role!=='admin'){body.innerHTML='<tr><td colspan="5">無權限</td></tr>';return}
 msg.textContent='正在載入客戶…';
 try{
  const {data,error}=await supabaseClient.from('profiles').select('id,email,role,status,created_at,approved_at').order('created_at',{ascending:false});
  if(error) throw error;
  const q=($('#customerSearch').value||'').trim().toLowerCase(), f=$('#customerStatusFilter').value;
  const rows=(data||[]).filter(x=>x.role==='customer'&&(!q||(x.email||'').toLowerCase().includes(q))&&(f==='all'||x.status===f));
  $('#customerCount').textContent=`共 ${rows.length} 位客戶`;
  body.innerHTML=rows.map(x=>`<tr><td>${esc(x.email||'—')}</td><td>客戶</td><td><span class="status ${x.status==='active'?'':'off'}">${({invited:'待審核／待啟用',active:'已啟用',rejected:'已拒絕',suspended:'已停用'})[x.status]||esc(x.status)}</span></td><td>${x.created_at?new Date(x.created_at).toLocaleDateString('zh-TW'):'—'}</td><td>${x.status!=='active'?`<button class="action" data-customer-action="active" data-customer-id="${x.id}">核准</button>`:''}${x.status!=='rejected'?`<button class="action" data-customer-action="rejected" data-customer-id="${x.id}">拒絕</button>`:''}${x.status!=='suspended'?`<button class="action" data-customer-action="suspended" data-customer-id="${x.id}">停用</button>`:`<button class="action" data-customer-action="active" data-customer-id="${x.id}">重新啟用</button>`}</td></tr>`).join('')||'<tr><td colspan="5">沒有符合條件的客戶</td></tr>';
  msg.textContent='客戶清單已更新。';
 }catch(e){msg.textContent='載入失敗：'+e.message+'；請確認 profiles 的管理員讀取政策已部署。';body.innerHTML='<tr><td colspan="5">無法載入客戶清單</td></tr>'}
}
async function setCustomerStatus(id,status){
 const label={active:'核准／啟用',rejected:'拒絕申請',suspended:'停用'}[status];
 if(!confirm(`確定要${label}這個客戶帳號嗎？`))return;
 try{const {data,error}=await supabaseClient.functions.invoke('admin-set-customer-status',{body:{user_id:id,status}});if(error)throw error;if(data?.error)throw new Error(data.error);toast(`已${label}`);await loadCustomers()}catch(e){toast('操作失敗：'+e.message+'。請確認 Edge Function 已部署。',true)}
}
document.addEventListener('click',e=>{let n=e.target.closest('[data-page]'),g=e.target.closest('[data-goto]');if(n)page(n.dataset.page);if(g)page(g.dataset.goto);let el=e.target.closest('[data-edit-l]');if(el)openModal('l',el.dataset.editL);el=e.target.closest('[data-edit-m]');if(el)openModal('m',el.dataset.editM);el=e.target.closest('[data-toggle-l]');if(el){let l=loc(el.dataset.toggleL);if(l.active&&state.machines.some(m=>m.locationId===l.id&&m.active)){toast('此場地仍有營運中的機台，請先停用所屬機台。',true);return}l.active=!l.active;save();renderAll();toast(l.active?'場地已啟用':'場地已停用')}el=e.target.closest('[data-toggle-m]');if(el){let m=machine(el.dataset.toggleM);if(!m.active&&!loc(m.locationId)?.active){toast('所屬場地已停用，請先啟用場地。',true);return}m.active=!m.active;save();renderAll();toast(m.active?'機台已啟用':'機台已停用')}});
$('#addLocation').onclick=()=>openModal('l');$('#addMachine').onclick=()=>state.locations.length?openModal('m'):(toast('請先新增場地。',true),page('locations'));$('#closeModal').onclick=$('#cancelModal').onclick=closeModal;$('#backdrop').onclick=e=>{if(e.target.id==='backdrop')closeModal()};$('#locSearch').oninput=renderLocations;$('#macSearch').oninput=renderMachines;$('#macFilter').onchange=renderMachines;$('#readingLoc').onchange=renderReadingMachines;['readingDate','readingCurrent','readingQty','readingPrevious','readingUnitCost'].forEach(id=>$('#'+id).addEventListener('input',updateReadingPreview));$('#readingMac').onchange=()=>{let mid=$('#readingMac').value,date=$('#readingDate').value,prev=latestReading(mid,date),base=$('#readingPrevious'),costInput=$('#readingUnitCost');base.value=prev?prev.current:Number(machine(mid)?.initialReading||0);base.dataset.autoFilled='true';base.readOnly=true;if(costInput)costInput.value=prev?Number(prev.unitCost||0):Number(machine(mid)?.unitCost||0);updateReadingPreview()};
$('#readingDate').addEventListener('change',()=>{let mid=$('#readingMac').value,date=$('#readingDate').value,prev=latestReading(mid,date),base=$('#readingPrevious'),costInput=$('#readingUnitCost');if(prev){base.value=prev.current;base.readOnly=true}else{base.value=Number(machine(mid)?.initialReading||0);base.readOnly=true}if(costInput)costInput.value=prev?Number(prev.unitCost||0):Number(machine(mid)?.unitCost||0);base.dataset.autoFilled='true';updateReadingPreview()});$('#hamb').onclick=()=>$('#sidebar').classList.toggle('open');$('#readingDate').value=today();
$('#readingForm').addEventListener('submit',e=>{e.preventDefault();updateReadingPreview();let m=machine($('#readingMac').value),date=$('#readingDate').value,current=Number($('#readingCurrent').value),quantity=Number($('#readingQty').value),unitCost=Number($('#readingUnitCost').value),prev=latestReading(m?.id,date),previous=Number(prev?.current??m?.initialReading??$('#readingPrevious').value??0);if(!m)return toast('請先建立場地與機台。',true);if(state.readings.some(r=>r.machineId===m.id&&r.date>date))return toast('請依照時間順序新增抄表紀錄；這台機器已有較晚日期的紀錄。',true);if(current<previous)return toast('目前讀數不能小於上次讀數，請確認數值。',true);if(!Number.isInteger(current)||!Number.isInteger(quantity)||current<0||quantity<0)return toast('讀數與出貨數量請輸入 0 或正整數。',true);if(!Number.isFinite(unitCost)||!Number.isInteger(unitCost)||unitCost<0)return toast('本次每件一般商品成本請輸入 0 或正整數。',true);let revenue=(current-previous)*Number(m.coin||0),cost=quantity*unitCost,record={id:uuid(),createdAt:Date.now(),date,locationId:m.locationId,machineId:m.id,machineNumber:m.number,previous,current,quantity,coin:Number(m.coin||0),unitCost,rent:Number(m.rent||0),revenue,cost,profit:revenue-cost};state.readings.push(record);save();$('#readingCurrent').value='';$('#readingQty').value='0';$('#readingFormPanel').classList.add('hidden');$('#readingsHistoryPanel').classList.remove('hidden');renderAll();toast(`抄表已儲存｜區間營收 ${money(record.revenue)}｜商品成本 ${money(record.cost)}｜區間營利 ${money(record.profit)}`)});
$('#newCampaign').onclick=()=>openCampaignForm();
$('#cancelCampaign').onclick=()=>{$('#campaignFormPanel').classList.add('hidden');campaignEditId=null};
$('#addCampaignItem').onclick=()=>addCampaignItem();
$('#campaignItems').addEventListener('input',updateCampaignPreview);
$('#campaignForm').addEventListener('submit',e=>{
 e.preventDefault();
 const existing=campaignEditId?state.campaigns.find(c=>c.id===campaignEditId):null;
 const name=$('#campaignName').value.trim();
 const startDate=$('#campaignStartDate').value;
 const startReadingRaw=$('#campaignStartReading').value.trim();
 const startReading=Number(startReadingRaw);
 const m=machine($('#campaignMachine').value);
 const items=$$('#campaignItems .campaign-item').map(row=>({id:row.dataset.itemId||uuid(),name:row.querySelector('[name="itemName"]').value.trim(),unitCost:Number(row.querySelector('[name="itemCost"]').value),quantity:Number(row.querySelector('[name="itemQty"]').value)}));
 if(!name)return toast('請輸入活動名稱。',true);
 if(!m)return toast('請選擇活動機台。',true);
 if(!startDate)return toast('請選擇活動開始日期。',true);
 if(startReadingRaw===''||!Number.isInteger(startReading)||startReading<0)return toast('請輸入有效的活動起始讀數。',true);
 if(!items.length||items.some(i=>!i.name||!Number.isFinite(i.unitCost)||i.unitCost<0||!Number.isInteger(i.quantity)||i.quantity<1))return toast('請確認每個品項都有名稱、有效成本與正整數數量。',true);
 const totalCost=items.reduce((sum,item)=>sum+item.unitCost*item.quantity,0);
 const next={
   ...(existing||{}),
   id:existing?.id||uuid(),
   name,machineId:m.id,machineNumber:m.number,startDate,startReading,
   // 結束日期與結束讀數只由「結束活動」操作寫入；編輯活動內容時保留既有結束資訊。
   endDate:existing?.endDate||'',
   endReading:existing?.endReading??null,
   coin:(existing&&existing.machineId===m.id)?Number(existing.coin??m.coin??10):Number(m.coin||10),
   items,totalCost,
   status:existing?.status==='ended'?'ended':'active',
   createdAt:existing?.createdAt||Date.now()
 };
 if(next.status==='ended'){
   if(!next.endDate||next.endReading==null)return toast('這筆已結束活動缺少結束資訊，請檢查資料。',true);
   if(next.endDate<next.startDate||Number(next.endReading)<Number(next.startReading))return toast('開始日期或起始讀數不可晚於既有的活動結束資料。',true);
   next.campaignMeterRevenue=(Number(next.endReading)-Number(next.startReading))*Number(next.coin||10);
   next.campaignProfit=next.campaignMeterRevenue-totalCost;
 }else{
   next.endDate='';next.endReading=null;next.campaignMeterRevenue=null;next.campaignProfit=null;
 }
 if(existing)state.campaigns=state.campaigns.map(c=>c.id===existing.id?next:c);
 else state.campaigns.push(next);
 save();
 $('#campaignFormPanel').classList.add('hidden');campaignEditId=null;
 renderAll();
 toast(existing?`活動已更新｜目前總成本 ${money(totalCost)}`:`特殊活動已儲存｜總成本 ${money(totalCost)}`);
});
$('#campaignTable').addEventListener('click',e=>{
 let edit=e.target.closest('[data-edit-c]');
 if(edit){openCampaignForm(edit.dataset.editC);return}
 let end=e.target.closest('[data-end-c]');
 if(end)endCampaign(end.dataset.endC);
 let del=e.target.closest('[data-delete-c]');
 if(del&&confirm('確定刪除這筆特殊活動？')){state.campaigns=state.campaigns.filter(c=>c.id!==del.dataset.deleteC);save();renderAll();toast('特殊活動已刪除')}
});
function downloadCsv(filename,rows){const csv='\uFEFF'+rows.map(r=>r.map(v=>`"${String(v??'').replace(/"/g,'""')}"`).join(',')).join('\r\n');const url=URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8;'})),a=document.createElement('a');a.href=url;a.download=filename;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);toast(`已匯出 ${filename}`)}
function exportProfitSummary(){const p=periodRange(),readings=state.readings.filter(inCurrentPeriod),campaigns=state.campaigns.filter(c=>c.startDate>=p.start&&c.startDate<p.end),rows=[['報表類型','營利分析總表'],['統計期間',p.start+' 至 '+dateMinusOne(p.end)],['匯出時間',new Date().toLocaleString('zh-TW')],[],['項目','金額 NT$'],['投幣營收',readings.reduce((s,r)=>s+Number(r.revenue||0),0)],['一般商品成本',readings.reduce((s,r)=>s+Number(r.cost||0),0)],['特殊活動成本',campaigns.reduce((s,c)=>s+Number(c.totalCost||0),0)],['目前月租金合計',rentTotal()],['估算營利',readings.reduce((s,r)=>s+Number(r.revenue||0)-Number(r.cost||0),0)-campaigns.reduce((s,c)=>s+Number(c.totalCost||0),0)-rentTotal()],['抄表筆數',readings.length],['出貨總數',readings.reduce((s,r)=>s+Number(r.quantity||0),0)],[],['場地','台號','狀態','本期抄表筆數','投幣營收','出貨數量','一般商品成本','特殊活動成本','月租金','估算營利','營利率%']];state.machines.forEach(m=>{const rr=readings.filter(r=>r.machineId===m.id),rev=rr.reduce((s,r)=>s+Number(r.revenue||0),0),cost=rr.reduce((s,r)=>s+Number(r.cost||0),0),qty=rr.reduce((s,r)=>s+Number(r.quantity||0),0),cc=campaigns.filter(c=>c.machineId===m.id).reduce((s,c)=>s+Number(c.totalCost||0),0),net=rev-cost-cc-(m.active?Number(m.rent||0):0);rows.push([loc(m.locationId)?.name||'',m.number,m.active?'營運中':'已停用',rr.length,rev,qty,cost,cc,Number(m.rent||0),net,rev?(net/rev*100).toFixed(2):'0.00'])});downloadCsv('營利分析總表.csv',rows)}
function exportReadingsDetail(){const p=periodRange(),arr=state.readings.filter(inCurrentPeriod).slice().sort((a,b)=>a.date.localeCompare(b.date));const rows=[['統計期間',p.start+' 至 '+dateMinusOne(p.end)],['日期','場地','台號','上次讀數','本次讀數','讀數差','每格投幣金額','投幣營收','出貨數量','每件商品成本','一般商品成本','區間營利','月租金快照','建立時間']];arr.forEach(r=>rows.push([r.date,loc(r.locationId)?.name||'',r.machineNumber||machine(r.machineId)?.number||'',r.previous,r.current,Number(r.current||0)-Number(r.previous||0),r.coin,r.revenue,r.quantity,r.unitCost,r.cost,Number(r.revenue||0)-Number(r.cost||0),r.rent||machine(r.machineId)?.rent||0,r.createdAt?new Date(r.createdAt).toLocaleString('zh-TW'):'']));downloadCsv('投幣抄表明細.csv',rows)}
function exportCampaignDetail(){const p=periodRange(),arr=state.campaigns.filter(c=>c.startDate>=p.start&&c.startDate<p.end);const rows=[['統計期間',p.start+' 至 '+dateMinusOne(p.end)],['活動名稱','場地','台號','開始日期','開始讀數','結束日期','結束讀數','每格投幣金額','活動狀態','活動成本','活動營收','活動營利','獎品品項','單件成本','數量','品項成本']];arr.forEach(c=>{const m=machine(c.machineId),items=c.items||[];if(!items.length)rows.push([c.name,loc(m?.locationId)?.name||'',m?.number||c.machineNumber||'',c.startDate,c.startReading,c.endDate||'',c.endReading??'',c.coin??m?.coin??'',c.status==='ended'?'已結束':'進行中',c.totalCost||0,c.status==='ended'?(c.campaignMeterRevenue||0):'',c.status==='ended'?(c.campaignProfit??(Number(c.campaignMeterRevenue||0)-Number(c.totalCost||0))):'','','','','']);else items.forEach(i=>rows.push([c.name,loc(m?.locationId)?.name||'',m?.number||c.machineNumber||'',c.startDate,c.startReading,c.endDate||'',c.endReading??'',c.coin??m?.coin??'',c.status==='ended'?'已結束':'進行中',c.totalCost||0,c.status==='ended'?(c.campaignMeterRevenue||0):'',c.status==='ended'?(c.campaignProfit??(Number(c.campaignMeterRevenue||0)-Number(c.totalCost||0))):'',i.name,i.unitCost,i.quantity,Number(i.unitCost||0)*Number(i.quantity||0)]))});downloadCsv('特殊活動明細.csv',rows)}
$('#exportSummaryCsv').onclick=exportProfitSummary;$('#exportReadingsCsv').onclick=exportReadingsDetail;$('#exportCampaignCsv').onclick=exportCampaignDetail;
function closeReadingForm(){ $('#readingFormPanel').classList.add('hidden');$('#readingsHistoryPanel').classList.remove('hidden'); }
$('#showReadingForm').onclick=()=>{if(!state.locations.length||!state.machines.length){toast('請先建立場地與機台。',true);return}$('#readingsHistoryPanel').classList.add('hidden');$('#readingFormPanel').classList.remove('hidden');$('#readingFormPanel').scrollIntoView({behavior:'smooth',block:'start'});};
$('#cancelReadingForm').onclick=$('#cancelReadingFormBottom').onclick=closeReadingForm;
$('#loginForm').addEventListener('submit',async e=>{
  e.preventDefault();
  if(!supabaseClient)return showAuth('請先完成 config.js 設定。');
  const btn=$('#loginButton');btn.disabled=true;btn.textContent='登入中…';
  let signedInThisAttempt=false;
  try{
    const {data,error}=await supabaseClient.auth.signInWithPassword({email:$('#loginEmail').value.trim(),password:$('#loginPassword').value});
    if(error)throw error;
    signedInThisAttempt=true;
    currentUser=data.user;
    await loadAccountProfile();
    await loadCloudState();
    showApp();renderAll();toast('登入成功，已載入雲端資料');
  }catch(err){
    const message=err?.message||'登入失敗，請稍後再試。';
    if(signedInThisAttempt){
      try{await supabaseClient.auth.signOut()}catch(signOutError){console.error('拒絕未啟用帳號後登出失敗：',signOutError)}
      currentUser=null;
      state={...emptyState};
      window.CLAW_ACCOUNT_PROFILE=null;
      showAuth(message);
    }else{
      showAuth('登入失敗：'+message);
    }
  }finally{btn.disabled=false;btn.textContent='登入夾夾管家'}
});
$('#showSignup').addEventListener('click',()=>{showAuth('申請帳號後，請依郵件完成驗證；帳號仍須等待平台管理員核准。');authView('signup')});
$('#showForgot').addEventListener('click',()=>{showAuth('輸入註冊信箱以取得密碼重設連結。');authView('forgot')});
$$('[data-auth-back]').forEach(b=>b.addEventListener('click',()=>{showAuth('請使用已啟用的帳號登入。');authView('login')}));
$('#signupForm').addEventListener('submit',async e=>{e.preventDefault();const email=$('#signupEmail').value.trim().toLowerCase(),password=$('#signupPassword').value;if(password!==$('#signupPassword2').value)return showAuth('兩次輸入的密碼不一致。');if(password.length<8)return showAuth('密碼至少需要 8 碼。');const btn=e.submitter;btn.disabled=true;try{const {data,error}=await supabaseClient.auth.signUp({email,password,options:{emailRedirectTo:authRedirectUrl()}});if(error)throw error;authView('login');showAuth(data.session?'帳號申請已送出，請等待管理員核准。':'申請已送出！請先到電子郵件完成驗證，再等待管理員核准。');}catch(err){showAuth('申請失敗：'+err.message);authView('signup')}finally{btn.disabled=false}});
$('#forgotForm').addEventListener('submit',async e=>{e.preventDefault();const btn=e.submitter;btn.disabled=true;try{const {error}=await supabaseClient.auth.resetPasswordForEmail($('#forgotEmail').value.trim(),{redirectTo:authRedirectUrl()});if(error)throw error;authView('login');showAuth('若此信箱已註冊，系統會寄送密碼重設連結。請檢查收件匣及垃圾郵件。');}catch(err){showAuth('無法寄送重設信：'+err.message);authView('forgot')}finally{btn.disabled=false}});
$('#resetForm').addEventListener('submit',async e=>{e.preventDefault();const a=$('#resetPassword').value,b=$('#resetPassword2').value;if(a!==b)return showAuth('兩次輸入的密碼不一致。');if(a.length<8)return showAuth('密碼至少需要 8 碼。');const btn=e.submitter;btn.disabled=true;try{const {error}=await supabaseClient.auth.updateUser({password:a});if(error)throw error;await supabaseClient.auth.signOut();authView('login');showAuth('密碼已更新，請使用新密碼登入。')}catch(err){showAuth('更新密碼失敗：'+err.message)}finally{btn.disabled=false}});
$('#accountButton').addEventListener('click',showAccount);$('#closeAccount').addEventListener('click',()=>$('#accountBackdrop').classList.add('hidden'));$('#accountBackdrop').addEventListener('click',e=>{if(e.target.id==='accountBackdrop')$('#accountBackdrop').classList.add('hidden')});
$('#changePasswordForm').addEventListener('submit',async e=>{e.preventDefault();const err=$('#passwordError');err.classList.add('hidden');const old=$('#currentPassword').value,next=$('#newPassword').value;if(next!==$('#newPassword2').value){err.textContent='兩次輸入的新密碼不一致。';err.classList.remove('hidden');return}if(next.length<8){err.textContent='新密碼至少需要 8 碼。';err.classList.remove('hidden');return}const btn=e.submitter;btn.disabled=true;try{const {error:verifyError}=await supabaseClient.auth.signInWithPassword({email:currentUser.email,password:old});if(verifyError)throw new Error('目前密碼不正確。');const {error}=await supabaseClient.auth.updateUser({password:next});if(error)throw error;$('#changePasswordForm').reset();toast('密碼已成功變更');$('#accountBackdrop').classList.add('hidden')}catch(ex){err.textContent='變更密碼失敗：'+ex.message;err.classList.remove('hidden')}finally{btn.disabled=false}});
$('#logoutButton').addEventListener('click',async()=>{if(supabaseClient)await supabaseClient.auth.signOut();currentUser=null;state={...emptyState};showAuth('已登出。');});
$('#historySearch').addEventListener('click',renderHistory);
$('#historyReset').addEventListener('click',()=>{setDefaultHistoryRange();renderHistory()});
$('#historyStart').addEventListener('change',renderHistory);
$('#historyEnd').addEventListener('change',renderHistory);
$('#refreshCustomers')?.addEventListener('click',loadCustomers);$('#customerSearch')?.addEventListener('input',loadCustomers);$('#customerStatusFilter')?.addEventListener('change',loadCustomers);
document.addEventListener('click',e=>{const b=e.target.closest('[data-customer-action]');if(b)setCustomerStatus(b.dataset.customerId,b.dataset.customerAction)});
const originalPageFn=page;
window.addEventListener('hashchange',()=>{});
setDefaultHistoryRange();
initializeSupabase();