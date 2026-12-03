const $=id=>document.getElementById(id);let currentRole='';const api=async(url,opt={})=>{let r=await fetch('/api'+url,{...opt,headers:{...(opt.headers||{}),'X-TopAvto-Portal':'staff',...(opt.body instanceof FormData?{}:{'Content-Type':'application/json'})}});let d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||'Ошибка запроса');return d};const money=n=>new Intl.NumberFormat('ru-RU',{style:'currency',currency:'RUB',maximumFractionDigits:0}).format(Number(n||0));const localDate=d=>d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let staffNotifications=[],staffNotificationFilter='all';
function renderStaffNotifications(){
 const unread=staffNotifications.filter(n=>!n.readAt).length;
 $('staffNotificationsCount').textContent=unread?'('+unread+')':'';
 $('staffNotificationMarkAll').classList.toggle('hidden',unread===0);
 $('staffNotificationFilterAll').classList.toggle('primary',staffNotificationFilter==='all');
 $('staffNotificationFilterUnread').classList.toggle('primary',staffNotificationFilter==='unread');
 const rows=staffNotificationFilter==='unread'?staffNotifications.filter(n=>!n.readAt):staffNotifications;
 $('staffNotificationsRows').innerHTML=rows.length?rows.map(n=>'<div class="item staff-notice '+(n.readAt?'is-read':'is-unread')+'"><div class="row ops-js-style-1"><b>'+esc(n.title)+'</b><span class="muted">'+esc(n.createdAt)+'</span></div><p>'+esc(n.body)+'</p>'+(n.readAt?'<span class="muted">Прочитано</span>':'<button class="btn primary" type="button" data-action="markStaffNotificationRead" data-action-args="['+n.id+']">Отметить прочитанным</button>')+'</div>').join(''):'<p class="muted">'+(staffNotificationFilter==='unread'?'Непрочитанных уведомлений нет.':'Уведомлений пока нет.')+'</p>';
}
window.setStaffNotificationFilter=(filter)=>{staffNotificationFilter=filter==='unread'?'unread':'all';renderStaffNotifications()};
async function loadStaffNotifications(){
 try{const d=await api('/notifications');staffNotifications=d.notifications||[];renderStaffNotifications()}
 catch(e){$('staffNotificationsRows').textContent=e.message}
}
window.markAllStaffNotificationsRead=async()=>{
 try{await Promise.all(staffNotifications.filter(n=>!n.readAt).map(n=>api('/notifications/'+n.id+'/read',{method:'PATCH',body:'{}'})));await loadStaffNotifications()}
 catch(e){alert(e.message)}
}
window.toggleStaffNotifications=async()=>{
 const panel=$('staffNotificationsPanel');
 panel.classList.toggle('hidden');
 if(!panel.classList.contains('hidden'))await loadStaffNotifications();
};
window.markStaffNotificationRead=async(id)=>{
 try{await api('/notifications/'+id+'/read',{method:'PATCH',body:'{}'});await loadStaffNotifications()}
 catch(e){alert(e.message)}
};
$('operationsQueueRefresh').addEventListener('click',loadOperations);$('operationsQueueFilter').addEventListener('change',loadOperations);$('operationsQueueMetrics').addEventListener('click',event=>{const button=event.target.closest('[data-queue-filter]');if(!button)return;$('operationsQueueFilter').value=button.dataset.queueFilter;loadOperations()});
async function init(){
 try{
  const d=await api('/auth/me');
  currentRole=d.user.tenantRole==='owner'?'manager':d.user.tenantRole;if(currentRole==='admin')$('staffPasswordPanel').classList.add('hidden');
  if(!['admin','manager'].includes(currentRole))throw Error('У этой учётной записи нет рабочего доступа');
  $('app').classList.remove('hidden');
  $('staffNotificationsButton').classList.remove('hidden');
  if(!d.user.mustChangePassword)await loadStaffNotifications();
  document.querySelectorAll('[data-roles]').forEach(el=>{if(!el.dataset.roles.split(',').includes(currentRole))el.classList.add('hidden')});
  if(d.user.mustChangePassword){
   document.querySelector('.tabs')?.classList.add('hidden');
   document.querySelectorAll('.view').forEach(el=>el.classList.add('hidden'));
   $('staffPasswordMessage').textContent='Для продолжения работы сначала замените временный пароль на постоянный (от 12 символов).';
  }
  const now=new Date(),first=new Date(now.getFullYear(),now.getMonth(),1),last=new Date(now.getFullYear(),now.getMonth()+1,0);
  $('from').value=localDate(first);$('to').value=localDate(last);$('economyFrom').value=localDate(first);$('economyTo').value=localDate(now);$('expenseDate').value=localDate(now);
  const firstTab=[...document.querySelectorAll('[data-tab]')].find(b=>!b.classList.contains('hidden'));
  if(firstTab&&!d.user.mustChangePassword)firstTab.click();
 }catch(e){$('login').classList.remove('hidden');$('staffLoginError').textContent=e.message}
}
$('incidentDate').value=localDate(new Date());
$('incidentType').addEventListener('change',()=>{$('incidentFineReference').required=$('incidentType').value==='traffic_fine'});
$('staffLoginForm').onsubmit=async e=>{
 e.preventDefault();$('staffLoginError').textContent='';
 try{
  const response=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({phone:$('staffLoginEmail').value.trim(),password:$('staffLoginPassword').value,remember:false})});
  const data=await response.json().catch(()=>({}));
  if(!response.ok){const error=Error(data.error||'Не удалось войти');error.code=data.code;throw error}
  location.reload();
 }catch(err){if(err.code==='TENANT_SELECTION_REQUIRED'){location.href='/business.html'}else $('staffLoginError').textContent=err.message}
};
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{if(b.classList.contains('hidden'))return;document.querySelectorAll('[data-tab]').forEach(x=>x.classList.toggle('active',x===b));document.querySelectorAll('.view').forEach(x=>x.classList.toggle('hidden',x.id!==b.dataset.tab||!x.dataset.roles.split(',').includes(currentRole)));({calendar:loadCalendar,operations:loadOperations,conditionHistory:loadConditionHistory,penalties:loadPenalties,incidents:loadIncidents,payments:loadPayments,maintenance:loadMaintenance,economy:loadEconomy,signatures:loadSignatures}[b.dataset.tab])()});$('staffPasswordForm').onsubmit=async e=>{
 e.preventDefault();$('staffPasswordMessage').textContent='';
 const currentPassword=$('staffCurrentPassword').value,newPassword=$('staffNewPassword').value;
 if(newPassword!==$('staffConfirmPassword').value){$('staffPasswordMessage').textContent='Новые пароли не совпадают';return}
 try{
  const d=await api('/auth/change-password',{method:'POST',body:JSON.stringify({currentPassword,newPassword})});
  $('staffPasswordForm').reset();
  $('staffPasswordMessage').textContent='Пароль изменён. Старые сессии завершены.';
  location.reload();
 }catch(err){$('staffPasswordMessage').textContent=err.message}
};
$('logout').onclick=async()=>{try{await api('/auth/logout',{method:'POST'})}catch{}finally{location.href='/operations.html'}};$('conditionHistoryRows').addEventListener('click',async event=>{const button=event.target.closest('[data-correct-odometer]');if(!button)return;const value=prompt('Введите правильный пробег, км',button.dataset.current);if(value===null)return;const odometerKm=Number(value);if(!Number.isSafeInteger(odometerKm)||odometerKm<0||odometerKm>10000000){alert('Введите целое число от 0 до 10 000 000');return;}const reason=prompt('Укажите причину исправления (не менее 5 символов)');if(reason===null)return;try{await api('/admin/vehicle-events/'+button.dataset.correctOdometer+'/odometer-corrections',{method:'POST',body:JSON.stringify({odometerKm,reason})});await refreshConditionHistory();alert('Пробег исправлен. Исходная запись и причина сохранены в истории.')}catch(error){alert(error.message)}});$('conditionHistoryPrint').onclick=()=>{
 if(!conditionHistoryData)return alert('Сначала загрузите историю автомобиля');
 const car=conditionHistoryData.car;
 const rows=conditionHistoryVisibleRows;
 const typeLabel=$('conditionHistoryType').selectedOptions[0]?.textContent||'Все события';
 const filterSummary=[typeLabel,$('conditionHistoryFrom').value?'с '+$('conditionHistoryFrom').value:'',$('conditionHistoryTo').value?'по '+$('conditionHistoryTo').value:'',$('conditionHistorySearch').value.trim()?'поиск: '+$('conditionHistorySearch').value.trim():''].filter(Boolean).join(' · ');
 const kind={inspection:'Осмотр',incident:'Инцидент',maintenance:'ТО / ремонт',expense:'Расход'};
 const details=item=>{
  if(item.type==='inspection')return 'Бронь #'+item.bookingId+' · '+(item.eventType==='handover'?'Выдача':'Возврат')+' · Пробег '+(item.odometerKm??'—')+' км · Топливо '+(item.fuelLevel??'—')+'% · Повреждений '+(JSON.parse(item.damageMarksJson||'[]').length);
  if(item.type==='incident')return (item.description||'')+' · Ремонт: '+(item.repairDescription||'не указано')+' · Стоимость ремонта: '+money(item.repairCost);
  if(item.type==='maintenance')return (item.description||'')+' · Плановый пробег: '+(item.odometerKm??'—')+' км'+(item.completedOdometerKm==null?'':' · Фактический пробег: '+item.completedOdometerKm+' км')+' · Стоимость: '+money(item.cost);
  return (item.category||'')+' · '+(item.description||'')+' · '+money(item.amount);
 };
 const rowsHtml=rows.map(item=>'<tr><td>'+esc(String(item.occurredAt||'').slice(0,10))+'</td><td>'+esc(kind[item.type]||item.type)+'</td><td>'+esc(details(item))+'</td></tr>').join('');
 const w=window.open('','_blank');
 if(!w)return alert('Разрешите всплывающие окна для печати отчёта');
 w.document.write('<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>История автомобиля — '+esc(car.name)+'</title><style>body{font:14px Arial,sans-serif;color:#172033;margin:28px}h1{font-size:22px}p{color:#475569}table{width:100%;border-collapse:collapse;margin-top:20px}th,td{border:1px solid #cbd5e1;padding:9px;text-align:left;vertical-align:top}th{background:#f1f5f9}@media print{body{margin:12mm}tr{break-inside:avoid}}</style></head><body><h1>История состояния автомобиля</h1><p><b>'+esc(car.name)+'</b> · '+esc(car.year)+' · '+esc(car.class)+' · Текущий пробег: '+(conditionHistoryData.currentOdometer==null?'не указан':Number(conditionHistoryData.currentOdometer).toLocaleString('ru-RU')+' км')+'</p><p>Фильтр: '+esc(filterSummary)+' · Записей в отчёте: '+rows.length+' · Сформировано: '+new Date().toLocaleString('ru-RU')+'</p><table><thead><tr><th>Дата</th><th>Событие</th><th>Подробности</th></tr></thead><tbody>'+rowsHtml+'</tbody></table></body></html>');
 w.onload=()=>w.print();
 w.document.close();
};$('conditionHistoryRefresh').onclick=()=>refreshConditionHistory(true);$('conditionHistoryCar').addEventListener('change',()=>{conditionHistoryData=null;refreshConditionHistory(true)});['conditionHistoryType','conditionHistoryFrom','conditionHistoryTo','conditionHistorySearch'].forEach(id=>$(id).addEventListener(id==='conditionHistorySearch'?'input':'change',()=>refreshConditionHistory(false)));$('calendarLoad').onclick=loadCalendar;
async function loadCalendar(){try{let d=await api(`/admin/calendar?from=${$('from').value}&to=${$('to').value}`);$('calendarRows').innerHTML=d.items.length?`<div class="ops-js-style-2"><table><thead><tr><th>Авто</th><th>Клиент</th><th>Период</th><th>Статус</th><th>Оплата</th><th>Сумма</th></tr></thead><tbody>${d.items.map(x=>`<tr><td>${esc(x.carName)} (#${x.carId})</td><td>${esc(x.customerName)}<br><small>${esc(x.customerPhone)}</small></td><td>${esc(x.startDate)} — ${esc(x.endDate)}</td><td>${esc(x.status)}</td><td>${esc(x.paymentStatus)}</td><td>${money(x.totalPrice)}</td></tr>`).join('')}</tbody></table></div>`:'<p class="muted">На этот период бронирований нет.</p>'}catch(e){$('calendarRows').textContent=e.message}}
function renderInspectionComparison(events,bookingId){const handover=events.find(e=>e.type==='handover'),returned=events.find(e=>e.type==='return');if(!handover||!returned)return '';const labels={second_key:'Второй комплект ключей',spare_wheel:'Запасное колесо',jack:'Домкрат',tools:'Набор инструментов',triangle:'Знак аварийной остановки',first_aid:'Аптечка',extinguisher:'Огнетушитель',mats:'Коврики',documents:'Комплект документов'};const statusOf=item=>item.status||(typeof item.present==='boolean'?(item.present?'present':'missing'):'not_checked');const before=new Map((JSON.parse(handover.inventory||'[]')).map(x=>[x.key,statusOf(x)])),after=new Map((JSON.parse(returned.inventory||'[]')).map(x=>[x.key,statusOf(x)]));const missing=Object.entries(labels).filter(([key])=>before.get(key)==='present'&&after.get(key)==='missing').map(([,label])=>label);const unverified=Object.entries(labels).filter(([key])=>!before.has(key)||!after.has(key)||before.get(key)==='not_checked'||after.get(key)==='not_checked').map(([,label])=>label);const km=Number(returned.km)-Number(handover.km),fuel=Number(returned.fuel)-Number(handover.fuel),damage=JSON.parse(returned.damageMarks||'[]').length-JSON.parse(handover.damageMarks||'[]').length;const inventorySummary=missing.length?'<p class="danger">Проверьте отсутствие: '+missing.map(esc).join(', ')+'</p>':unverified.length?'<p class="muted">Не все позиции проверены: '+unverified.map(esc).join(', ')+'</p>':'<p class="muted">По проверенной комплектности пропаж не выявлено. Сверьте фотографии и схему повреждений.</p>';return '<div class="inspection-comparison"><b>Сравнение осмотров</b><p>Пробег: +'+km.toLocaleString('ru-RU')+' км · топливо: '+(fuel>0?'+':'')+fuel+' п.п. · отметки повреждений: '+(damage>0?'+':'')+damage+'</p><a class="btn small" href="/api/admin/bookings/'+bookingId+'/inspection-comparison" target="_blank" rel="noopener">Фото и подробный отчёт</a>'+inventorySummary+'</div>';}
function queueDate(value){return new Date(String(value||'').slice(0,10)+'T00:00:00')}
function queueDateLabel(value){return queueDate(value).toLocaleDateString('ru-RU',{day:'2-digit',month:'long',year:'numeric'})}
function renderOperationsQueue(operations,documents){
 const today=queueDate(localDate(new Date())),week=new Date(today);week.setDate(week.getDate()+7);
 const pending=operations.filter(x=>x.bookingStatus==='confirmed'&&x.reviewStatus==='pending');
 const pickups=operations.filter(x=>x.bookingStatus==='confirmed'&&x.reviewStatus==='approved'&&!x.events.some(e=>e.type==='handover')&&queueDate(x.startDate)<=week);
 const openReturns=operations.filter(x=>['confirmed','completed'].includes(x.bookingStatus)&&x.events.some(e=>e.type==='handover')&&!x.events.some(e=>e.type==='return')&&queueDate(x.endDate)<=week);
 const overdue=openReturns.filter(x=>queueDate(x.endDate)<today);
 const tasks=pending.map(x=>({kind:'documents',priority:0,booking:x,title:'Проверить документы',detail:'Заявка ожидает решения'}))
  .concat(pickups.map(x=>({kind:'pickup',priority:1,booking:x,title:'Подготовить автомобиль к выдаче',detail:'Выдача: '+queueDateLabel(x.startDate)})))
  .concat(openReturns.map(x=>({kind:queueDate(x.endDate)<today?'overdue':'return',priority:queueDate(x.endDate)<today?0:2,booking:x,title:queueDate(x.endDate)<today?'Просрочен возврат':'Ожидается возврат',detail:'Плановый возврат: '+queueDateLabel(x.endDate)})))
  .sort((a,b)=>a.priority-b.priority||String(a.booking.startDate).localeCompare(String(b.booking.startDate)));
 const filter=$('operationsQueueFilter').value,visible=filter==='all'?tasks:tasks.filter(t=>t.kind===filter);
 $('operationsQueueMetrics').innerHTML=[['Проверка документов',pending.length,'documents'],['Подготовка выдачи',pickups.length,'pickup'],['Возвраты за 7 дней',openReturns.length,'return'],['Просроченные возвраты',overdue.length,'overdue']].map(x=>'<button class="ops-queue-metric" type="button" data-queue-filter="'+x[2]+'"><span>'+x[0]+'</span><b>'+x[1]+'</b></button>').join('');
 $('operationsQueueRows').innerHTML=visible.length?visible.map(t=>{
  const x=t.booking,docs=documents.filter(d=>Number(d.bookingId)===Number(x.bookingId));
  const approved=docs.filter(d=>d.status==='approved').length,pendingDocs=docs.filter(d=>d.status==='pending').length,rejected=docs.filter(d=>d.status==='rejected').length;
  let action='';
  if(t.kind==='documents')action='<a class="btn primary" href="/admin.html?tab=documents&bookingId='+encodeURIComponent(x.bookingId)+'">Проверить документы</a>';
  if(t.kind==='pickup')action='<button class="btn primary" type="button" data-action="inspect" data-action-event="click" data-action-args="['+x.bookingId+',\'handover\']">Оформить выдачу</button>';
  if(t.kind==='return'||t.kind==='overdue')action='<button class="btn primary" type="button" data-action="inspect" data-action-event="click" data-action-args="['+x.bookingId+',\'return\']">Оформить возврат</button>';
  const docsInfo='<p class="muted">Паспорт и права: '+approved+'/2 одобрено · ожидают: '+pendingDocs+' · отклонено: '+rejected+'</p>';
  return '<article class="item ops-queue-task '+(t.kind==='overdue'?'is-overdue':'')+'"><div class="row ops-queue-task-head"><b>#'+x.bookingId+' · '+esc(x.carName)+'</b><span class="pill">'+esc(t.title)+'</span></div><p>'+esc(x.customerName)+' · '+esc(x.startDate)+' — '+esc(x.endDate)+'</p><p class="muted">'+esc(t.detail)+'</p>'+(t.kind==='documents'?docsInfo:'')+'<div class="actions">'+action+'<button class="btn small" type="button" data-action="showBookingOperations" data-action-event="click" data-action-args="['+x.bookingId+']">История осмотров</button></div></article>';
 }).join(''):'<p class="muted">По выбранному фильтру активных задач нет.</p>';
}
window.showBookingOperations=id=>{const card=Array.from(document.querySelectorAll('#operationRows .item')).find(el=>el.textContent.includes('#'+id+' ·'));if(card)card.scrollIntoView({behavior:'smooth',block:'center'});else alert('Запись осмотров для бронирования №'+id+' не найдена в текущем списке.')};
async function loadOperations(){try{const [d,docData]=await Promise.all([api('/admin/operations'),api('/admin/documents')]);renderOperationsQueue(d.operations||[],docData.documents||[]);$('operationRows').innerHTML=d.operations.map(x=>{let types=x.events.map(e=>e.type);return `<article class="item"><h3>#${x.bookingId} · ${esc(x.carName)}</h3><div>${esc(x.customerName)} · ${x.startDate} — ${x.endDate}</div><p><span class="pill">${esc(x.bookingStatus)}</span> ${types.map(esc).join(' / ')||'Осмотры не проведены'}</p>${x.events.map(e=>`<div class="inspection-event"><p class="muted">${e.type==='handover'?'Выдача':'Возврат'}: ${e.km} км · топливо ${e.fuel}% · ${esc(e.notes)}</p><p class="muted">Подпись клиента: ${e.hasSignature?'сохранена':'нет'} · отметок повреждений: ${(JSON.parse(e.damageMarks||'[]')).length}</p><a class="btn small" href="/api/admin/bookings/${x.bookingId}/inspection-act/${e.type}" target="_blank" rel="noopener">Открыть акт / PDF</a>${e.photos?.length?'<div class="inspection-photo-gallery">'+e.photos.map(photo=>'<a href="/api/admin/vehicle-events/'+e.id+'/photos/'+photo.id+'" target="_blank" rel="noopener"><img class="inspection-photo-thumb" src="/api/admin/vehicle-events/'+e.id+'/photos/'+photo.id+'" alt="Фото осмотра"></a>').join('')+'</div>':e.legacyPhoto?'<div class="inspection-photo-gallery"><a href="/api/admin/vehicle-events/'+e.id+'/photos/legacy" target="_blank" rel="noopener"><img class="inspection-photo-thumb" src="/api/admin/vehicle-events/'+e.id+'/photos/legacy" alt="Фото осмотра"></a></div>':''}</div>`).join('')}${renderInspectionComparison(x.events,x.bookingId)}<div class="actions">${!types.includes('handover')?`<button class="btn primary" data-action="inspect" data-action-event="click" data-action-args='[${x.bookingId},"handover"]'>Оформить выдачу</button>`:''}${types.includes('handover')&&!types.includes('return')?`<button class="btn primary" data-action="inspect" data-action-event="click" data-action-args='[${x.bookingId},"return"]'>Оформить возврат</button>`:''}${['admin','manager'].includes(currentRole)?`<button class="btn" data-action="addPenalty" data-action-event="click" data-action-args='[${x.bookingId}]'>Добавить начисление</button>`:''}</div></article>`}).join('')||'<p>Нет бронирований.</p>'}catch(e){$('operationRows').textContent=e.message}}
let conditionHistoryData=null,conditionHistoryVisibleRows=[];
async function loadConditionHistory(){
 try{
  const data=await api('/admin/cars'),select=$('conditionHistoryCar'),selected=select.value;
  select.innerHTML=(data.cars||[]).map(car=>'<option value="'+car.id+'">'+esc(car.name)+' · #'+car.id+(car.active?'':' · архив')+'</option>').join('');
  if(selected&&[...select.options].some(option=>option.value===selected))select.value=selected;
  if(!select.value){$('conditionHistoryRows').innerHTML='<p class="muted">В автопарке пока нет автомобилей.</p>';return;}
  await refreshConditionHistory();
 }catch(e){$('conditionHistoryRows').textContent=e.message}
}
async function refreshConditionHistory(force=true){
 const carId=$('conditionHistoryCar').value;
 if(!carId)return;
 try{
  if(force||!conditionHistoryData||String(conditionHistoryData.car.id)!==String(carId))conditionHistoryData=await api('/admin/vehicles/'+encodeURIComponent(carId)+'/condition-history');
  const data=conditionHistoryData;
  const car=data.car,counts=data.counts||{};
  $('conditionHistorySummary').classList.remove('hidden');
  $('conditionHistorySummary').innerHTML='<b>'+esc(car.name)+'</b> · '+esc(car.year)+' · '+esc(car.class)+'<br>Текущий зафиксированный пробег: <b>'+(data.currentOdometer==null?'не указан':Number(data.currentOdometer).toLocaleString('ru-RU')+' км')+'</b><br>Осмотров: '+counts.inspections+' · Инцидентов: '+counts.incidents+' · Записей ТО: '+counts.maintenance+' · Расходов: '+counts.expenses;
  const labels={damage:'Повреждение',accident:'ДТП',traffic_fine:'Штраф ПДД',fuel:'Топливо',other:'Другое'};
  const maintenanceStatus={planned:'Запланировано',completed:'Выполнено',cancelled:'Отменено'};
  const type=$('conditionHistoryType')?.value||'all',from=$('conditionHistoryFrom')?.value||'',to=$('conditionHistoryTo')?.value||'',query=($('conditionHistorySearch')?.value||'').trim().toLocaleLowerCase('ru-RU');
  const rows=(data.history||[]).filter(item=>{
   const date=String(item.occurredAt||'').slice(0,10);
   if(type!=='all'&&item.type!==type)return false;
   if(from&&date<from)return false;
   if(to&&date>to)return false;
   if(query){const haystack=[item.description,item.repairDescription,item.maintenanceType,item.category,item.customerName,item.conditionNotes,item.incidentType,item.eventType].filter(Boolean).join(' ').toLocaleLowerCase('ru-RU');if(!haystack.includes(query))return false;}
   return true;
  });
  conditionHistoryVisibleRows=rows;
  $('conditionHistoryResultCount').textContent='Показано записей: '+rows.length+' из '+(data.history||[]).length;
  $('conditionHistoryRows').innerHTML=rows.length?'<div class="condition-history-list">'+rows.map(item=>{
   if(item.type==='inspection'){
    const damage=JSON.parse(item.damageMarksJson||'[]'),inventory=JSON.parse(item.inventoryJson||'[]');
    const photos=(item.photos||[]).map(photo=>'<a href="/api/admin/vehicle-events/'+item.id+'/photos/'+photo.id+'" target="_blank" rel="noopener"><img class="inspection-photo-thumb" src="/api/admin/vehicle-events/'+item.id+'/photos/'+photo.id+'" alt="Фото осмотра"></a>').join('');
    const legacy=item.legacyPhoto?'<a href="/api/admin/vehicle-events/'+item.id+'/photos/legacy" target="_blank" rel="noopener"><img class="inspection-photo-thumb" src="/api/admin/vehicle-events/'+item.id+'/photos/legacy" alt="Фото осмотра"></a>':'';
    const corrections=(item.corrections||[]).map(c=>'<p class="muted">Пробег исправлен: '+Number(c.odometerKm).toLocaleString('ru-RU')+' км · '+esc(c.reason)+' · '+esc(c.correctedBy)+' · '+esc(c.createdAt)+'</p>').join('');const original=item.corrections?.length?'<p class="muted">Исходное показание: '+Number(item.originalOdometerKm).toLocaleString('ru-RU')+' км</p>':'';const correctionButton=item.id===data.latestOdometerEventId?'<button class="btn small" type="button" data-correct-odometer="'+item.id+'" data-current="'+item.odometerKm+'">Исправить пробег</button>':'';return '<article class="item condition-history-item"><div class="row ops-js-style-1"><b>'+ (item.eventType==='handover'?'Выдача автомобиля':'Возврат автомобиля')+'</b><span class="muted">'+esc(item.occurredAt)+'</span></div><p>Бронь #'+item.bookingId+' · '+esc(item.customerName)+'</p><p>Пробег: <b>'+Number(item.odometerKm).toLocaleString('ru-RU')+' км</b> · Топливо: '+item.fuelLevel+'%</p>'+original+corrections+'<p>Отметок повреждений: '+damage.length+' · Позиций комплектности: '+inventory.length+'</p>'+(item.conditionNotes?'<p>'+esc(item.conditionNotes)+'</p>':'')+'<a class="btn small" href="/api/admin/bookings/'+item.bookingId+'/inspection-act/'+item.eventType+'" target="_blank" rel="noopener">Открыть акт / PDF</a> '+correctionButton+(photos||legacy?'<div class="inspection-photo-gallery">'+photos+legacy+'</div>':'')+'</article>';
   }
   if(item.type==='incident'){
    return '<article class="item condition-history-item"><div class="row ops-js-style-1"><b>'+esc(labels[item.incidentType]||item.incidentType)+'</b><span class="muted">'+esc(item.occurredAt)+'</span></div><p>Бронь #'+item.bookingId+(item.customerName?' · '+esc(item.customerName):'')+'</p><p>'+esc(item.description)+'</p><p>Начисление: '+money(item.amount)+' · Оценка ремонта: '+money(item.repairCost)+' · Факт: '+(item.repairActualCost==null?'—':money(item.repairActualCost))+' · Статус: '+esc(item.status)+' · Ремонт: '+esc(({not_assessed:'Требует оценки',planned:'Запланирован',in_progress:'В работе',completed:'Завершён',not_required:'Не требуется'})[item.repairStatus]||'Требует оценки')+'</p>'+(item.repairCompletedAt?'<p>Ремонт завершён: '+esc(item.repairCompletedAt.slice(0,10))+'</p>':'')+(item.repairDescription?'<p>Работы: '+esc(item.repairDescription)+'</p>':'')+(item.photoAvailable?'<a class="btn small" href="/api/admin/incidents/'+item.id+'/photo" target="_blank" rel="noopener">Фото инцидента</a>':'')+'</article>';
   }
   if(item.type==='maintenance'){
    return '<article class="item condition-history-item"><div class="row ops-js-style-1"><b>ТО / ремонт: '+esc(item.maintenanceType)+'</b><span class="muted">'+esc(item.occurredAt)+'</span></div><p>'+esc(item.description)+'</p><p>Плановый пробег: '+(item.odometerKm==null?'—':Number(item.odometerKm).toLocaleString('ru-RU')+' км')+(item.completedOdometerKm==null?'':' · Факт выполнения: '+Number(item.completedOdometerKm).toLocaleString('ru-RU')+' км')+' · Стоимость: '+money(item.cost)+' · '+esc(maintenanceStatus[item.status]||item.status)+'</p></article>';
   }
   return '<article class="item condition-history-item"><div class="row ops-js-style-1"><b>Расход автомобиля</b><span class="muted">'+esc(item.occurredAt)+'</span></div><p>'+esc(item.category)+' · '+money(item.amount)+'</p><p>'+esc(item.description)+'</p></article>';
  }).join('')+'</div>':'<p class="muted">История по этому автомобилю пока пуста. Она будет пополняться после осмотров, фиксации инцидентов, обслуживания и расходов.</p>';
 }catch(e){$('conditionHistoryRows').textContent=e.message}
}
let inspectionBookingId=null,inspectionEventType=null,inspectionPreviewUrls=[],inspectionDamageMarks=[],signatureDrawing=false,signatureHasInk=false;
const inspectionInventoryItems=[['second_key','Второй комплект ключей'],['spare_wheel','Запасное колесо'],['jack','Домкрат'],['tools','Набор инструментов'],['triangle','Знак аварийной остановки'],['first_aid','Аптечка'],['extinguisher','Огнетушитель'],['mats','Коврики'],['documents','Комплект документов']];
function renderInspectionInventory(){ $('inspectionInventory').innerHTML=inspectionInventoryItems.map(([key,label])=>'<label class="inventory-item"><span>'+label+'</span><select data-inventory-key="'+key+'"><option value="not_checked" selected>Не проверено</option><option value="present">Есть</option><option value="missing">Нет</option><option value="not_applicable">Не предусмотрено</option></select></label>').join('');}
renderInspectionInventory();
const signatureCanvas=$('inspectionSignatureCanvas'),signatureContext=signatureCanvas.getContext('2d');
function clearSignature(){signatureContext.clearRect(0,0,signatureCanvas.width,signatureCanvas.height);signatureHasInk=false;}
function signaturePoint(event){const rect=signatureCanvas.getBoundingClientRect();return{x:(event.clientX-rect.left)*signatureCanvas.width/rect.width,y:(event.clientY-rect.top)*signatureCanvas.height/rect.height};}
signatureCanvas.addEventListener('pointerdown',event=>{event.preventDefault();signatureCanvas.setPointerCapture(event.pointerId);const point=signaturePoint(event);signatureContext.beginPath();signatureContext.moveTo(point.x,point.y);signatureDrawing=true;signatureHasInk=true;});
signatureCanvas.addEventListener('pointermove',event=>{if(!signatureDrawing)return;const point=signaturePoint(event);signatureContext.lineWidth=4;signatureContext.lineCap='round';signatureContext.lineJoin='round';signatureContext.strokeStyle='#172033';signatureContext.lineTo(point.x,point.y);signatureContext.stroke();});
for(const eventName of ['pointerup','pointercancel','lostpointercapture'])signatureCanvas.addEventListener(eventName,()=>{signatureDrawing=false;});
$('clearInspectionSignature').addEventListener('click',clearSignature);
function renderDamageMarks(){
 const group=$('damageMarkers'),list=$('damageMarkList');group.replaceChildren();list.replaceChildren();
 const labels={scratch:'Царапина',dent:'Вмятина',chip:'Скол',crack:'Трещина'};
 inspectionDamageMarks.forEach((mark,index)=>{
  const ns='http://www.w3.org/2000/svg',circle=document.createElementNS(ns,'circle'),label=document.createElementNS(ns,'text');
  circle.setAttribute('cx',String(mark.x*0.3));circle.setAttribute('cy',String(mark.y*0.5));circle.setAttribute('r','11');circle.setAttribute('fill','#b51f3b');circle.setAttribute('stroke','#fff');circle.setAttribute('stroke-width','2');
  label.setAttribute('x',String(mark.x*0.3));label.setAttribute('y',String(mark.y*0.5+4));label.setAttribute('text-anchor','middle');label.setAttribute('fill','#fff');label.setAttribute('font-size','12');label.setAttribute('font-weight','700');label.textContent=String(index+1);
  group.append(circle,label);
  const item=document.createElement('li');item.textContent=labels[mark.kind]+' №'+(index+1);list.append(item);
 });
 $('damageMarkCount').textContent='Отметок: '+inspectionDamageMarks.length;
}
$('damageMap').addEventListener('click',event=>{
 if(inspectionDamageMarks.length>=30){$('inspectionError').textContent='Можно добавить не более 30 отметок.';return;}
 const rect=$('damageMap').getBoundingClientRect(),x=Math.round(Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width))*1000),y=Math.round(Math.max(0,Math.min(1,(event.clientY-rect.top)/rect.height))*1000);
 inspectionDamageMarks.push({x,y,kind:$('damageKind').value});renderDamageMarks();$('inspectionError').textContent='';
});
$('clearDamageMarks').addEventListener('click',()=>{inspectionDamageMarks=[];renderDamageMarks();});
function clearInspectionPhotoPreview(){inspectionPreviewUrls.forEach(url=>URL.revokeObjectURL(url));inspectionPreviewUrls=[];$('inspectionPhotoPreview').replaceChildren();}
$('inspectionPhoto').addEventListener('change',()=>{
 clearInspectionPhotoPreview();const files=Array.from($('inspectionPhoto').files||[]),total=files.reduce((sum,file)=>sum+file.size,0);
 if(files.length>8||total>32*1024*1024||files.some(file=>!['image/jpeg','image/png'].includes(file.type)||file.size>8*1024*1024)){$('inspectionError').textContent='Выберите до 8 фотографий JPG/PNG: не более 8 МБ каждая и 32 МБ суммарно.';$('inspectionPhoto').value='';return;}
 $('inspectionError').textContent='';
 files.forEach(file=>{const url=URL.createObjectURL(file);inspectionPreviewUrls.push(url);const item=document.createElement('div');item.className='inspection-photo-preview-item';const image=document.createElement('img');image.src=url;image.alt=file.name;const caption=document.createElement('span');caption.textContent=file.name;item.append(image,caption);$('inspectionPhotoPreview').append(item);});
});
function closeInspection(){ $('inspectionDialog').classList.remove('open');$('inspectionForm').reset();$('inspectionError').textContent='';clearInspectionPhotoPreview();clearSignature();inspectionDamageMarks=[];renderDamageMarks();inspectionBookingId=null;inspectionEventType=null; }
window.inspect=(id,type)=>{
 inspectionBookingId=id;inspectionEventType=type;
 $('inspectionTitle').textContent=type==='handover'?'Осмотр перед выдачей':'Осмотр при возврате';
 $('inspectionSubtitle').textContent=type==='handover'?'Зафиксируйте состояние автомобиля до передачи клиенту.':'Зафиксируйте состояние автомобиля после возврата клиентом.';
 $('inspectionFuel').value='100';$('inspectionNotes').value='Без замечаний';$('inspectionSigner').value='';$('inspectionSignature').value='';clearSignature();inspectionDamageMarks=[];renderDamageMarks();renderInspectionInventory();
 $('inspectionDialog').classList.add('open');$('inspectionKm').focus();
};
$('inspectionClose').onclick=closeInspection;
$('inspectionDialog').addEventListener('click',e=>{if(e.target===$('inspectionDialog'))closeInspection()});
$('inspectionForm').addEventListener('submit',async e=>{
 e.preventDefault();const km=Number($('inspectionKm').value),fuel=Number($('inspectionFuel').value),signer=$('inspectionSigner').value.trim(),signature=$('inspectionSignature').value.trim(),photos=Array.from($('inspectionPhoto').files||[]);
 if(!Number.isSafeInteger(km)||km<0||!Number.isInteger(fuel)||fuel<0||fuel>100){$('inspectionError').textContent='Проверьте пробег и уровень топлива.';return}
 if(signer.length<2||signature!==signer){$('inspectionError').textContent='Повторное ФИО клиента должно полностью совпадать.';return}
 if(!signatureHasInk){$('inspectionError').textContent='Попросите клиента поставить подпись пальцем или стилусом.';return}
 if(photos.length>8||photos.reduce((sum,file)=>sum+file.size,0)>32*1024*1024||photos.some(file=>!['image/jpeg','image/png'].includes(file.type)||file.size>8*1024*1024)){$('inspectionError').textContent='Проверьте количество, формат и размер фотографий.';return}
 const form=new FormData();form.append('eventType',inspectionEventType);form.append('odometerKm',String(km));form.append('fuelLevel',String(fuel));form.append('conditionNotes',$('inspectionNotes').value);form.append('signedBy',signer);form.append('signatureText',signature);form.append('signatureData',signatureCanvas.toDataURL('image/png'));form.append('damageMarks',JSON.stringify(inspectionDamageMarks));form.append('inventory',JSON.stringify(Array.from(document.querySelectorAll('[data-inventory-key]')).map(input=>({key:input.dataset.inventoryKey,status:input.value}))));photos.forEach(photo=>form.append('photos',photo));
 const button=$('inspectionSubmit');button.disabled=true;button.textContent='Сохраняем…';$('inspectionError').textContent='';
 try{await api(`/admin/bookings/${inspectionBookingId}/inspection`,{method:'POST',body:form});closeInspection();await loadOperations();alert('Осмотр сохранён.');}
 catch(error){$('inspectionError').textContent=error.message;}
 finally{button.disabled=false;button.textContent='Сохранить осмотр';}
});
window.addPenalty=async(id)=>{let reason=prompt('Причина начисления');if(!reason)return;let amount=Number(prompt('Сумма начисления (в основных единицах валюты)'));if(!Number.isInteger(amount)||amount<=0)return alert('Введите целую положительную сумму');try{await api(`/admin/bookings/${id}/penalties`,{method:'POST',body:JSON.stringify({reason,amount})});alert('Начисление добавлено');loadPenalties()}catch(e){alert(e.message)}};
async function loadIncidents(){
 try{
  const [data,operations]=await Promise.all([api('/admin/incidents'),api('/admin/operations')]);
  const select=$('incidentBooking'),selected=select.value;
  select.innerHTML=(operations.operations||[]).map(x=>`<option value="${x.bookingId}">#${x.bookingId} · ${esc(x.carName)} · ${esc(x.customerName)} · ${esc(x.startDate)}</option>`).join('');
  if(selected)select.value=selected;
  const rows=data.incidents||[];
  const typeLabels={damage:'Повреждение',accident:'ДТП',traffic_fine:'Штраф ПДД',fuel:'Топливо',other:'Другое'};
  const statusLabels={reported:'Зафиксирован',charged:'Начислено клиенту',resolved:'Решён',waived:'Списан'};
  const repairStatusLabels={not_assessed:'Требует оценки',planned:'Запланирован',in_progress:'В работе',completed:'Завершён',not_required:'Не требуется'};
  $('incidentRows').innerHTML=rows.length?'<div class="ops-js-style-2"><table><thead><tr><th>Дата события</th><th>Бронь / авто</th><th>Тип и описание</th><th>Начисление</th><th>Ремонт</th><th>Статус инцидента</th><th>Статус ремонта</th><th>Фото / действия</th></tr></thead><tbody>'+rows.map(x=>`<tr><td>${esc(x.incidentDate||x.createdAt)}${x.fineReference?'<br><small>Постановление: '+esc(x.fineReference)+'</small>':''}</td><td>#${x.bookingId}<br>${esc(x.carName)}<br><small>${esc(x.customerName)}</small></td><td><b>${typeLabels[x.incidentType]||x.incidentType}</b><br>${esc(x.description)}</td><td>${money(x.amount)}${x.chargeCustomer?'<br><small>Начислено клиенту</small>':''}</td><td>Оценка: ${money(x.repairCost)}${x.repairActualCost!=null?`<br><small>Факт: ${money(x.repairActualCost)}</small>`:'' }${x.repairDescription?'<br><small>'+esc(x.repairDescription)+'</small>':''}</td><td>${statusLabels[x.status]||x.status}</td><td>${repairStatusLabels[x.repairStatus]||repairStatusLabels.not_assessed}${x.repairCompletedAt?'<br><small>'+esc(x.repairCompletedAt.slice(0,10))+'</small>':''}</td><td>${x.photoAvailable?`<button class="btn" data-action="openIncidentPhoto" data-action-event="click" data-action-args='[${x.id}]'>Фото</button>`:'—'} ${(['admin','manager'].includes(currentRole))?`<button class="btn" data-action="updateIncidentRepair" data-action-event="click" data-action-args='[${x.id}]'>Изменить этап ремонта</button>`:''} ${(['admin','manager'].includes(currentRole)&&(x.status==='reported'||x.status==='charged'))?`<button class="btn" data-action="setIncidentStatus" data-action-event="click" data-action-args='[${x.id},"resolved"]'>Решён</button><button class="btn" data-action="setIncidentStatus" data-action-event="click" data-action-args='[${x.id},"waived"]'>Списать</button>`:''}</td></tr>`).join('')+'</tbody></table></div>':'<p class="muted">Инцидентов пока нет.</p>';
 }catch(e){$('incidentRows').textContent=e.message}
}
window.openIncidentPhoto=async id=>{
 const popup=window.open('about:blank','_blank');if(!popup){alert('Разрешите открытие новой вкладки для просмотра фото');return}
 try{const response=await fetch('/api/admin/incidents/'+id+'/photo',{headers:{'X-TopAvto-Portal':'staff'}});if(!response.ok)throw Error('Фото недоступно');const blob=await response.blob(),url=URL.createObjectURL(blob);popup.location.href=url;setTimeout(()=>URL.revokeObjectURL(url),60000)}
 catch(e){popup.close();alert(e.message)}
};
window.updateIncidentRepair=async(id)=>{
 const options=['not_assessed','planned','in_progress','completed','not_required'];
 const labels=['Требует оценки','Запланирован','В работе','Завершён','Не требуется'];
 const choice=prompt('Выберите этап ремонта:\n'+options.map((value,index)=>(index+1)+'. '+labels[index]).join('\n')+'\nВведите номер от 1 до 5:');
 if(choice===null)return;
 const status=options[Number(choice)-1];
 if(!status)return alert('Укажите номер от 1 до 5');
 let repairDescription,actualRepairCost,blocksBooking=false,blockStartDate,blockEndDate;
 if(status==='planned'||status==='in_progress'){
  blocksBooking=confirm('Закрыть автомобиль для новых бронирований на период ремонта?');
  if(blocksBooking){blockStartDate=prompt('Дата начала недоступности (ГГГГ-ММ-ДД):');if(blockStartDate===null)return;blockEndDate=prompt('Дата окончания недоступности (ГГГГ-ММ-ДД):');if(blockEndDate===null)return;}
 }
 if(status==='completed'){
  repairDescription=prompt('Опишите выполненные ремонтные работы:');if(repairDescription===null)return;if(!repairDescription.trim())return alert('Нужно указать выполненные работы');
  const rawCost=prompt('Фактическая стоимость завершённого ремонта в рублях (0, если расходов не было):','0');if(rawCost===null)return;
  if(!/^\d+$/.test(rawCost.trim())||Number(rawCost)>10000000)return alert('Укажите целую сумму от 0 до 10 000 000 ₽');
  actualRepairCost=Number(rawCost);
 }
 try{await api('/admin/incidents/'+id+'/repair-status',{method:'PATCH',body:JSON.stringify({status,...(repairDescription!==undefined?{repairDescription}:{}),...(status==='completed'?{actualRepairCost}:{}),blocksBooking,...(blocksBooking?{blockStartDate,blockEndDate}:{})})});await loadIncidents()}
 catch(e){alert(e.message)}
};
window.setIncidentStatus=async(id,status)=>{
 try{await api('/admin/incidents/'+id+'/status',{method:'PATCH',body:JSON.stringify({status})});await loadIncidents()}
 catch(e){alert(e.message)}
};
$('incidentForm').onsubmit=async e=>{
 e.preventDefault();$('incidentMessage').textContent='';
 const form=new FormData();
 form.append('incidentType',$('incidentType').value);
 form.append('description',$('incidentDescription').value.trim());
 form.append('amount',$('incidentAmount').value||'0');
 form.append('incidentDate',$('incidentDate').value);
 form.append('fineReference',$('incidentFineReference').value.trim());
 form.append('repairCost',$('incidentRepairCost').value||'0');
 form.append('repairDescription',$('incidentRepairDescription').value.trim());
 form.append('chargeCustomer',$('incidentChargeCustomer').checked?'true':'false');
 const photo=$('incidentPhoto').files[0];if(photo)form.append('photo',photo);
 try{await api('/admin/bookings/'+$('incidentBooking').value+'/incidents',{method:'POST',body:form});$('incidentForm').reset();$('incidentAmount').value='0';$('incidentRepairCost').value='0';$('incidentDate').value=localDate(new Date());$('incidentMessage').textContent='Инцидент и связанные расходы сохранены';await loadIncidents()}
 catch(err){$('incidentMessage').textContent=err.message}
};
$('incidentRefresh').onclick=loadIncidents;
async function loadPenalties(){try{let d=await api('/admin/penalties');$('penaltyRows').innerHTML=d.penalties.map(x=>`<div class="item"><b>#${x.booking_id} · ${esc(x.carName)}</b> — ${esc(x.customerName)}<p>${esc(x.reason)} · ${money(x.amount)} · <span class="pill">${esc(x.status)}</span></p><div class="actions">${x.status!=='paid'?`<button class="btn" data-action="penaltyStatus" data-action-event="click" data-action-args='[${x.id},"paid"]'>Отмечено оплачено</button>`:''}${x.status!=='waived'?`<button class="btn" data-action="penaltyStatus" data-action-event="click" data-action-args='[${x.id},"waived"]'>Списать</button>`:''}</div></div>`).join('')||'<p>Начислений пока нет.</p>'}catch(e){$('penaltyRows').textContent=e.message}}window.penaltyStatus=async(id,status)=>{try{await api(`/admin/penalties/${id}/status`,{method:'PATCH',body:JSON.stringify({status})});loadPenalties()}catch(e){alert(e.message)}};
const expenseCategoryNames={fuel:'Топливо',insurance:'Страхование',wash:'Мойка и химчистка',tax:'Налоги и сборы',parking:'Парковка',fine:'Штрафы',other:'Прочее'};
async function loadEconomy(){
 try{
  const from=$('economyFrom').value,to=$('economyTo').value;
  const [report,expenses,carsData]=await Promise.all([
   api('/admin/fleet-profitability?'+new URLSearchParams({from,to})),
   api('/admin/expenses?'+new URLSearchParams({from,to})),
   api('/admin/cars')
  ]);
  const carSelect=$('expenseCar'),selected=carSelect.value;
  carSelect.innerHTML=(carsData.cars||[]).filter(c=>c.active).map(c=>`<option value="${c.id}">${esc(c.name)} · #${c.id}</option>`).join('');
  if(selected)carSelect.value=selected;
  const totals=report.totals;
  $('profitabilityRows').innerHTML='<div class="notice">Период: '+esc(report.from)+' — '+esc(report.to)+' · Оплачено: <b>'+money(totals.paidRevenue)+'</b> · Расходы: <b>'+money(totals.totalExpenses)+'</b> · Финансовый результат: <b>'+money(totals.netProfit)+'</b></div>'+(report.items.length?'<div class="ops-js-style-2"><table><thead><tr><th>Автомобиль</th><th>Оплаченная выручка</th><th>ТО и ремонт</th><th>Другие расходы</th><th>Всего расходов</th><th>Результат</th></tr></thead><tbody>'+report.items.map(x=>`<tr><td>${esc(x.carName)}</td><td>${money(x.paidRevenue)}</td><td>${money(x.maintenanceExpenses)}</td><td>${money(x.otherExpenses)}</td><td>${money(x.totalExpenses)}</td><td><b>${money(x.netProfit)}</b></td></tr>`).join('')+'</tbody></table></div>':'<p class="muted">Нет активных автомобилей.</p>');
  $('expenseRows').innerHTML=expenses.expenses.length?'<div class="ops-js-style-2"><table><thead><tr><th>Дата</th><th>Автомобиль</th><th>Категория</th><th>Комментарий</th><th>Сумма</th></tr></thead><tbody>'+expenses.expenses.map(x=>`<tr><td>${esc(x.expenseDate)}</td><td>${esc(x.carName)}</td><td>${expenseCategoryNames[x.category]||esc(x.category)}</td><td>${esc(x.description)}</td><td>${money(x.amount)}</td></tr>`).join('')+'</tbody></table></div>':'<p class="muted">Расходов за выбранный период пока нет.</p>';
 }catch(e){$('profitabilityRows').textContent=e.message}
}
$('economyRefresh').onclick=loadEconomy;
$('expenseForm').onsubmit=async e=>{
 e.preventDefault();$('expenseMessage').textContent='';
 const payload={carId:Number($('expenseCar').value),category:$('expenseCategory').value,expenseDate:$('expenseDate').value,amount:Number($('expenseAmount').value),description:$('expenseDescription').value.trim()};
 try{
  await api('/admin/expenses',{method:'POST',body:JSON.stringify(payload)});
  $('expenseForm').reset();$('expenseDate').value=localDate(new Date());
  $('expenseMessage').textContent='Расход сохранён';await loadEconomy();
 }catch(err){$('expenseMessage').textContent=err.message}
};
async function loadMaintenance(){
 try{
  const [data,carsData,alertData]=await Promise.all([api('/admin/maintenance'),api('/admin/cars'),api('/admin/maintenance/alerts?withinDays=7&withinKm=500')]);
  const select=$('maintenanceCar'),selected=select.value;
  select.innerHTML=(carsData.cars||[]).map(c=>`<option value="${c.id}">${esc(c.name)} · #${c.id}</option>`).join('');
  if(selected)select.value=selected;
  const alerts=alertData.alerts||[];
  $('maintenanceAlerts').innerHTML=alerts.length
   ?'<p><b>Просрочено: '+alertData.counts.overdue+'</b> · Скоро: '+alertData.counts.dueSoon+' <span class="muted">(по дате или в пределах 500 км до планового пробега)</span></p><div class="ops-js-style-2"><table><thead><tr><th>Статус</th><th>Автомобиль</th><th>Работы</th><th>Срок по дате</th><th>Пробег</th></tr></thead><tbody>'+alerts.map(a=>`<tr><td><span class="pill ${a.alertType==='overdue'?'cancelled':'confirmed'}">${a.alertType==='overdue'?'Просрочено':'Скоро'}</span></td><td>${esc(a.carName)}</td><td>${esc(a.type)}</td><td>${a.daysUntil<0?'Просрочено на '+Math.abs(a.daysUntil)+' дн.':a.daysUntil+' дн.'}</td><td>${a.odometerKm==null?'Не задан':a.remainingKm<=0?'Превышение на '+Math.abs(a.remainingKm).toLocaleString('ru-RU')+' км':'Осталось '+a.remainingKm.toLocaleString('ru-RU')+' км'}</td></tr>`).join('')+'</tbody></table></div>'
   :'<p class="muted">Просроченных работ и ТО в ближайшие 7 дней или 500 км нет.</p>';
  const rows=data.maintenance||[];
  $('maintenanceRows').innerHTML=rows.length?'<div class="ops-js-style-2"><table><thead><tr><th>Автомобиль</th><th>Работы</th><th>Период</th><th>Плановый пробег</th><th>Стоимость</th><th>Статус</th><th>Действия</th></tr></thead><tbody>'+rows.map(m=>{
   const state=({planned:'Запланировано',completed:'Выполнено',cancelled:'Отменено'})[m.status]||m.status;
   const actions=m.status==='planned'? `<div class="actions"><button class="btn primary" data-action="setMaintenanceStatus" data-action-event="click" data-action-args='[${m.id},"completed"]'>Выполнено</button><button class="btn" data-action="setMaintenanceStatus" data-action-event="click" data-action-args='[${m.id},"cancelled"]'>Отменить</button></div>`:(m.completedAt?esc(m.completedAt):'—');
   return `<tr><td>${esc(m.carName)}</td><td><b>${esc(m.type)}</b><br><small>${esc(m.description)}</small></td><td>${esc(m.dueDate)}${m.endDate&&m.endDate!==m.dueDate?` — ${esc(m.endDate)}`:""}${m.blocksBooking?'<br><small class="danger">Недоступен для аренды</small>':""}</td><td>${m.odometerKm==null?'—':m.odometerKm.toLocaleString('ru-RU')+' км'}${m.completedOdometerKm==null?'':'<br><small>Факт: '+Number(m.completedOdometerKm).toLocaleString('ru-RU')+' км</small>'}</td><td>${money(m.cost)}</td><td>${state}</td><td>${actions}</td></tr>`;
  }).join('')+'</tbody></table></div>':'<p class="muted">Записей пока нет. Добавьте плановое ТО или выполненную работу.</p>';
 }catch(e){$('maintenanceRows').textContent=e.message}
}
window.setMaintenanceStatus=async(id,status)=>{
 try{
  let completedOdometerKm;
  if(status==='completed'){
   const raw=prompt('Фактический пробег при выполнении работ, км. Можно оставить поле пустым, если пробег не фиксировался.');
   if(raw===null)return;
   if(raw.trim()!==''){completedOdometerKm=Number(raw);if(!Number.isSafeInteger(completedOdometerKm)||completedOdometerKm<0||completedOdometerKm>10000000)return alert('Введите целое число от 0 до 10 000 000');}
  }
  await api('/admin/maintenance/'+id+'/status',{method:'PATCH',body:JSON.stringify({status,...(completedOdometerKm===undefined?{}:{completedOdometerKm})})});
  await loadMaintenance();
 }catch(e){alert(e.message)}
};
function syncMaintenanceDates(){
 const start=$('maintenanceDueDate').value,blocked=$('maintenanceBlocksBooking').checked,end=$('maintenanceEndDate');
 end.required=blocked;
 if(start){
  const next=new Date(start+'T00:00:00');next.setDate(next.getDate()+1);
  const min=localDate(next);end.min=min;
  if(blocked&&(!end.value||end.value<min))end.value=min;
 }else{end.min='';}
}
$('maintenanceDueDate').onchange=syncMaintenanceDates;
$('maintenanceBlocksBooking').onchange=syncMaintenanceDates;
$('maintenanceForm').onsubmit=async e=>{
 e.preventDefault();$('maintenanceMessage').textContent='';
 const payload={carId:Number($('maintenanceCar').value),type:$('maintenanceType').value.trim(),description:$('maintenanceDescription').value.trim(),dueDate:$('maintenanceDueDate').value,endDate:$('maintenanceEndDate').value||null,blocksBooking:$('maintenanceBlocksBooking').checked,odometerKm:$('maintenanceOdometer').value===''?null:Number($('maintenanceOdometer').value),cost:Number($('maintenanceCost').value||0)};
 try{await api('/admin/maintenance',{method:'POST',body:JSON.stringify(payload)});$('maintenanceForm').reset();$('maintenanceDueDate').value=localDate(new Date());$('maintenanceEndDate').value='';$('maintenanceBlocksBooking').checked=false;$('maintenanceCost').value='0';syncMaintenanceDates();$('maintenanceMessage').textContent='Запись сохранена';await loadMaintenance()}
 catch(err){$('maintenanceMessage').textContent=err.message}
};
async function loadPayments(){
 try{
  const [paymentData,refundData,cancellationData]=await Promise.all([api('/admin/payments'),api('/admin/refunds'),api('/admin/cancellation-requests')]);
  const rows=paymentData.payments||[],refunds=refundData.refunds||[],cancellations=cancellationData.requests||[];
  $('paymentRows').innerHTML=rows.length?'<div class="ops-js-style-2"><table><thead><tr><th>Дата</th><th>Заказ</th><th>Автомобиль</th><th>Клиент</th><th>Провайдер</th><th>Оплачено</th><th>Возвращено</th><th>Доступно к возврату</th><th>Статус</th></tr></thead><tbody>'+rows.map(p=>{const state=({paid:'Оплачено',pending:'Ожидает оплаты',failed:'Ошибка',refunded:'Возвращено полностью'})[p.status]||p.status;return `<tr><td>${esc(p.paidAt||p.createdAt)}</td><td>#${p.bookingId}</td><td>${esc(p.carName)}</td><td>${esc(p.customerName)}<br><small>${esc(p.userEmail)}</small></td><td>${esc(p.provider)}</td><td>${money(p.amount)}</td><td>${money(p.refundedAmount)}</td><td>${money(p.refundableAmount)}</td><td>${state}</td></tr>`}).join('')+'</tbody></table></div>':'<p class="muted">Платежей пока нет.</p>';
  $('refundPayment').innerHTML=rows.filter(p=>p.status==='paid'&&Number(p.refundableAmount)>0).map(p=>`<option value="${p.id}">Платёж #${p.id} · бронь #${p.bookingId} · остаток ${money(p.refundableAmount)}</option>`).join('')||'<option value="">Нет платежей с доступной суммой возврата</option>';
  $('refundRows').innerHTML=refunds.length?'<div class="ops-js-style-2"><table><thead><tr><th>Заявка</th><th>Платёж</th><th>Клиент</th><th>Причина</th><th>Сумма</th><th>Статус</th><th>Действия</th></tr></thead><tbody>'+refunds.map(r=>{
   const state=({requested:'Ожидает согласования',approved:'Согласован — ожидает выполнения',rejected:'Отклонён',processed:'Возврат выполнен'})[r.status]||r.status;
   let actions='';
   if(r.status==='requested')actions=`<button class="btn primary" type="button" data-action="updateRefundStatus" data-action-event="click" data-action-args='[${r.id},"approved"]'>Согласовать</button> <button class="btn" type="button" data-action="updateRefundStatus" data-action-event="click" data-action-args='[${r.id},"rejected"]'>Отклонить</button>`;
   if(r.status==='approved')actions=`<input id="refundProviderId-${r.id}" placeholder="ID возврата в Т-Банке" class="ops-js-style-3"><button class="btn primary" type="button" data-action="updateRefundStatus" data-action-event="click" data-action-args='[${r.id},"processed"]'>Зафиксировать возврат</button>`;
   return `<tr><td>#${r.id}<br><small>${esc(r.createdAt)}</small></td><td>#${r.paymentId} / бронь #${r.bookingId}</td><td>${esc(r.customerName)}</td><td>${esc(r.reason)}</td><td>${money(r.amount)}</td><td>${state}</td><td>${actions||'—'}${r.providerRefundId?'<br><small>ID: '+esc(r.providerRefundId)+'</small>':''}</td></tr>`;
  }).join('')+'</tbody></table></div>':'<p class="muted">Заявок на возврат пока нет.</p>';
  $('cancellationRows').innerHTML=cancellations.length?'<div class="ops-js-style-2"><table><thead><tr><th>Заявка</th><th>Бронь</th><th>Автомобиль</th><th>Клиент</th><th>Период</th><th>Причина</th><th>Статус</th><th>Решение</th></tr></thead><tbody>'+cancellations.map(r=>{
   const state=({requested:'Ожидает решения',approved:'Одобрено',rejected:'Отклонено'})[r.status]||r.status;
   const actions=r.status==='requested'?`<button class="btn primary" type="button" data-action="updateCancellationStatus" data-action-event="click" data-action-args='[${r.id},"approved"]'>Одобрить</button> <button class="btn" type="button" data-action="updateCancellationStatus" data-action-event="click" data-action-args='[${r.id},"rejected"]'>Отклонить</button>`:'—';
   return `<tr><td>#${r.id}<br><small>${esc(r.createdAt)}</small></td><td>#${r.bookingId}</td><td>${esc(r.carName)}</td><td>${esc(r.customerName)}<br><small>${esc(r.customerEmail)}</small></td><td>${esc(r.startDate)} — ${esc(r.endDate)}</td><td>${esc(r.reason)}</td><td>${state}${r.reviewNote?'<br><small>'+esc(r.reviewNote)+'</small>':''}</td><td>${actions}</td></tr>`;
  }).join('')+'</tbody></table></div>':'<p class="muted">Запросов на отмену пока нет.</p>';
 }catch(e){$('paymentRows').textContent=e.message;$('refundRows').textContent=e.message;$('cancellationRows').textContent=e.message}
}
window.updateCancellationStatus=async(id,status)=>{
 const note=status==='rejected'?(prompt('Комментарий к отказу (необязательно):')||''):'';
 try{
  const result=await api('/admin/cancellation-requests/'+id+'/status',{method:'PATCH',body:JSON.stringify({status,note})});
  if(result.refundRequestId)alert('Бронь отменена. Создан запрос на возврат №'+result.refundRequestId+' на сумму '+money(result.refundAmount)+'. Завершите возврат отдельно в журнале платежей.');
  await loadPayments();
 }catch(e){alert(e.message)}
};
$('refundForm').onsubmit=async e=>{
 e.preventDefault();$('refundMessage').textContent='';
 const paymentId=$('refundPayment').value;
 try{
  if(!paymentId)throw Error('Нет доступного платежа для возврата');
  await api('/admin/payments/'+paymentId+'/refunds',{method:'POST',body:JSON.stringify({amount:Number($('refundAmount').value),reason:$('refundReason').value.trim()})});
  $('refundForm').reset();$('refundMessage').textContent='Запрос создан. Денежная операция не выполнялась.';
  await loadPayments();
 }catch(err){$('refundMessage').textContent=err.message}
};
window.updateRefundStatus=async(id,status)=>{
 const payload={status};
 if(status==='processed'){
  payload.providerRefundId=$('refundProviderId-'+id)?.value.trim();
  if(!payload.providerRefundId){alert('Укажите ID фактически выполненного возврата у платёжного провайдера');return}
 }
 try{await api('/admin/refunds/'+id+'/status',{method:'PATCH',body:JSON.stringify(payload)});await loadPayments()}
 catch(err){alert(err.message)}
};
async function loadSignatures(){try{let d=await api('/admin/signatures');$('signatureRows').innerHTML=d.signatures.map(x=>`<div class="item"><b>Бронирование #${x.bookingId}</b><p>${esc(x.signerName)} · ${esc(x.email)}</p><span class="muted">${esc(x.signedAt)} · ${esc(x.startDate)} — ${esc(x.endDate)}</span></div>`).join('')||'<p>Подтверждений пока нет.</p>'}catch(e){$('signatureRows').textContent=e.message}}init();
