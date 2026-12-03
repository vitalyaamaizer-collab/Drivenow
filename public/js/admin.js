const $=id=>document.getElementById(id);let me=null,cars=[],bookings=[],customers=[],documents=[],currentVehicleProfileId=null,followupCustomers=[];
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const money=n=>new Intl.NumberFormat('ru-RU',{style:'currency',currency:'RUB',maximumFractionDigits:0}).format(Number(n||0));
const date=s=>s?new Date(s+'T00:00:00').toLocaleDateString('ru-RU'):'—';
const status=s=>`<span class="pill ${s}">${({pending_review:'Ожидает проверки',confirmed:'Подтверждено',cancelled:'Отменено',rejected:'Отказано',completed:'Завершено'}[s]||s)}</span>`;
async function api(url,opts={}){const r=await fetch('/api'+url,{...opts,headers:{'Content-Type':'application/json','X-TopAvto-Portal':'staff',...(opts.headers||{})}});let d={};try{d=await r.json()}catch{}if(!r.ok){const error=Error(d.error||'Ошибка запроса');error.code=d.code;throw error}return d}
function showApp(user){me=user;$('loginView').classList.add('hidden');$('app').classList.remove('hidden');$('adminEmail').textContent=user.phone||user.email||'';}
function applyRequestedAdminTab(){const params=new URLSearchParams(location.search),tab=params.get('tab');if(!['overview','finance','analytics','calendar','bookings','cars','customers','followups','documents','staff','promos','extras','audit','rentals','crm','reports'].includes(tab))return;if(tab==='documents'&&params.get('bookingId'))$('documentBookingFilter').value=params.get('bookingId');activate(tab)}
async function boot(){try{const session=await api('/auth/me');if(!['owner','manager'].includes(session.user.tenantRole))throw Error('Для входа нужен аккаунт владельца или управляющего');if(session.user.mustChangePassword){location.href='/operations.html';return}const d=await api('/admin/session');showApp(d.user);await loadOverview();applyRequestedAdminTab()}catch(e){$('loginView').classList.remove('hidden');$('app').classList.add('hidden');$('loginError').textContent=e.message}}
$('loginForm').addEventListener('submit',async e=>{e.preventDefault();$('loginError').textContent='';try{const d=await api('/auth/login',{method:'POST',body:JSON.stringify({phone:$('email').value,password:$('password').value,remember:$('remember').checked})});if(!['owner','manager'].includes(d.user.tenantRole))throw Error('Недостаточно прав: нужен аккаунт владельца или управляющего');if(d.user.mustChangePassword){location.href='/operations.html';return}showApp(d.user);await loadOverview();applyRequestedAdminTab()}catch(err){if(err.code==='TENANT_SELECTION_REQUIRED'){location.href='/business.html'}else $('loginError').textContent=err.message}});
$('logout').onclick=async()=>{try{await api('/auth/logout',{method:'POST'})}finally{location.reload()}};
function activate(tab){const aliases={bookings:'rentals',calendar:'rentals',customers:'crm',documents:'crm',followups:'crm',finance:'reports',analytics:'reports'},groups={rentals:['bookings','calendar'],crm:['customers','documents','followups'],reports:['finance','analytics']};tab=aliases[tab]||tab;const selected=groups[tab]||[tab];document.querySelectorAll('.nav button').forEach(b=>b.classList.toggle('active',b.dataset.tab===tab));['overview','finance','analytics','calendar','bookings','cars','customers','followups','documents','staff','promos','extras','audit'].forEach(t=>$(t+'Tab').classList.toggle('hidden',!selected.includes(t)));$('pageTitle').textContent=({overview:'Обзор',rentals:'Аренда: заявки и календарь',crm:'Клиенты и документы',reports:'Финансы и аналитика',finance:'Финансы',analytics:'Аналитика бизнеса',calendar:'Календарь автопарка',bookings:'Бронирования',cars:'Автопарк',customers:'Клиенты',followups:'Повторные контакты',documents:'Документы',staff:'Сотрудники',promos:'Промокоды',extras:'Дополнительные услуги',audit:'Журнал действий'})[tab];const loaders={overview:loadOverview,finance:loadFinance,analytics:loadAnalytics,calendar:loadFleetCalendar,bookings:loadBookings,cars:loadCars,customers:loadCustomers,followups:loadFollowups,documents:loadDocuments,staff:loadStaff,promos:loadPromos,extras:loadExtras,audit:loadAudit};selected.forEach(t=>loaders[t]?.())}
document.querySelectorAll('.nav button').forEach(b=>b.onclick=()=>activate(b.dataset.tab));document.querySelectorAll('[data-go]').forEach(b=>b.onclick=()=>activate(b.dataset.go));$('dailyControl').addEventListener('click',event=>{const link=event.target.closest('[data-open-tab]');if(link){event.preventDefault();activate(link.dataset.openTab)}});
function table(headers,rows){return rows.length?`<table><thead><tr>${headers.map(h=>`<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`:'<div class="empty">Пока нет данных</div>'}
function analyticsRange(){
 const now=new Date(),iso=d=>[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
 if(!$('analyticsFrom').value)$('analyticsFrom').value=iso(new Date(now.getFullYear(),now.getMonth(),1));
 if(!$('analyticsTo').value)$('analyticsTo').value=iso(now);
 return {from:$('analyticsFrom').value,to:$('analyticsTo').value};
}
async function loadAnalytics(){
 try{
  const range=analyticsRange();
  if(range.from>range.to)throw Error('Начало периода не может быть позже его окончания');
  const query=new URLSearchParams(range).toString();
  const [summary,profitability,bookingData,overview]=await Promise.all([
   api('/admin/finance-summary?'+query),
   api('/admin/fleet-profitability?'+query),
   api('/admin/bookings'),
   api('/admin/overview')
  ]);
  const allBookings=bookingData.bookings||[];
  const inRange=allBookings.filter(b=>{
   const stamp=String(b.createdAt||b.startDate||'').slice(0,10);
   return stamp&&stamp>=range.from&&stamp<=range.to;
  });
  const completed=inRange.filter(b=>b.status==='completed').length;
  const pending=inRange.filter(b=>b.status==='confirmed'&&b.reviewStatus==='pending').length;
  const rejected=inRange.filter(b=>b.reviewStatus==='rejected').length;
  const confirmed=inRange.filter(b=>b.status==='confirmed'&&b.reviewStatus!=='pending'&&b.reviewStatus!=='rejected').length;
  const cancelled=inRange.filter(b=>b.status==='cancelled'&&b.reviewStatus!=='rejected').length;
  const conversion=inRange.length?Math.round((confirmed+completed)/inRange.length*100):0;
  const rows=profitability.items||[];
  const totalFleetProfit=rows.reduce((sum,item)=>sum+Number(item.netProfit||0),0);
  $('analyticsMetrics').innerHTML=[
   ['Аренды с началом в периоде',inRange.length,'Группировка по дате начала аренды'],
   ['Оплаченные поступления',money(summary.netRevenue),'После фактических возвратов и оплаченных начислений'],
   ['Операционный результат',money(summary.operatingResult),'После учтённых расходов и ТО'],
   ['Средний результат на авто',money(rows.length?totalFleetProfit/rows.length:0),'Среднее по автомобилям в отчёте'],
   ['Конверсия в подтверждение',conversion+'%','Подтверждённые и завершённые заявки']
  ].map(v=>'<div class="metric"><div class="metric-label">'+v[0]+'</div><div class="metric-value">'+v[1]+'</div><div class="metric-note">'+v[2]+'</div></div>').join('');
  $('analyticsBookingFunnel').innerHTML=[
   ['Подтверждено',confirmed],['Завершено',completed],['На проверке',pending],['Отменено',cancelled],['Отклонено',rejected]
  ].map(v=>'<div class="metric"><div class="metric-label">'+v[0]+'</div><div class="metric-value">'+v[1]+'</div><div class="metric-note">'+(inRange.length?Math.round(v[1]/inRange.length*100):0)+'% от заявок</div></div>').join('');
  const monthly=overview.monthly||[],max=Math.max(1,...monthly.map(x=>Number(x.revenue||0)));
  $('analyticsRevenueChart').innerHTML=monthly.length?monthly.map(x=>'<div class="bar-col"><div class="bar-track" title="'+money(x.revenue)+'"><div class="bar bar-height-'+Math.min(100,Math.max(2,Math.round(Number(x.revenue||0)/max*100)))+'"></div></div><div class="bar-label">'+esc(x.month.slice(5))+'/'+esc(x.month.slice(2,4))+'</div></div>').join(''):'<div class="empty">Пока нет данных</div>';
  $('analyticsFleetProfit').innerHTML=table(['Автомобиль','Занято, дней','Загрузка','Оплаченная выручка','Расходы','Результат'],rows.slice().sort((a,b)=>Number(b.netProfit||0)-Number(a.netProfit||0)).map(v=>'<tr><td>'+esc(v.carName)+'</td><td>'+Number(v.bookedDays||0)+'</td><td>'+Number(v.utilizationPct||0).toLocaleString('ru-RU',{maximumFractionDigits:1})+'%</td><td>'+money(v.paidRevenue)+'</td><td>'+money(v.totalExpenses)+'</td><td><b>'+money(v.netProfit)+'</b></td></tr>'));
 }catch(e){alert(e.message)}
}
window.loadAnalytics=loadAnalytics;
async function loadStaffAlerts(){
 try{
  const d=await api('/admin/alerts'),alerts=d.alerts||[];
  $('staffAlerts').innerHTML=alerts.length?alerts.map(item=>'<div class="notice"><div class="metric-label">'+esc(item.priority==='critical'?'СРОЧНО':item.priority==='high'?'ТРЕБУЕТ ВНИМАНИЯ':'ПРЕДСТОЯЩЕЕ СОБЫТИЕ')+'</div><b>'+esc(item.title)+'</b><div>'+esc(item.body)+'</div><a href="'+esc(item.href)+'">Открыть задачу →</a></div>').join(''):'<div class="empty">Срочных задач нет. Новые заявки и события появятся здесь автоматически.</div>';
  $('staffAlertsUpdated').textContent='Обновлено: '+new Date(d.generatedAt||Date.now()).toLocaleTimeString('ru-RU');
 }catch(e){$('staffAlerts').innerHTML='<div class="empty">Не удалось обновить уведомления: '+esc(e.message)+'</div>'}
}
window.loadStaffAlerts=loadStaffAlerts;
async function loadOverview(){try{const d=await api('/admin/overview'),b=d.bookings;await loadStaffAlerts();$('metrics').innerHTML=[['Бронирования',b.total||0,`${b.active||0} активных`],['Оплачено',money(b.paidRevenue),'Фактически полученные платежи'],['Потенциальная выручка',money(b.bookedRevenue),'Подтверждённые и завершённые аренды'],['Загрузка автопарка',(d.utilization||0)+'%','Занятость за последние 30 дней'],['Клиенты',d.customers,'Зарегистрировано'],['Автомобили',d.cars.active||0,`из ${d.cars.total} в базе`]].map(x=>`<div class="metric"><div class="metric-label">${x[0]}</div><div class="metric-value">${x[1]}</div><div class="metric-note">${x[2]}</div></div>`).join('');const o=d.operations||{},controlItems=[
 ['Ожидают проверки',o.pendingApprovals||0,'#bookings','Открыть заявки'],
 ['Выдачи сегодня',o.pickupsToday||0,'/operations.html','Операции'],
 ['Возвраты сегодня',o.returnsToday||0,'/operations.html','Операции'],
 ['Просроченные возвраты',o.overdueReturns||0,'/operations.html','Проверить'],
 ['Открытые инциденты',o.openIncidents||0,'/operations.html','Инциденты'],
 ['Просроченное ТО',o.overdueMaintenance||0,'/fleet-control.html','Автопарк'],
 ['Неоплаченные начисления',o.unpaidPenalties||0,'/operations.html','Финансы'],
 ['Ремонты по инцидентам',o.repairsInProgress||0,'/operations.html','Журнал инцидентов']
];$('dailyControl').innerHTML=controlItems.map((x,i)=>'<div class="metric"><div class="metric-label">'+x[0]+'</div><div class="metric-value">'+x[1]+'</div><div class="metric-note">'+(i===6?money(o.unpaidPenaltyAmount||0)+' · ':'')+(x[2]==='#bookings'?'<a href="#" data-open-tab="bookings">'+x[3]+' →</a>':'<a href="'+x[2]+'">'+x[3]+' →</a>')+'</div></div>').join('');const max=Math.max(1,...d.monthly.map(x=>x.revenue));$('chart').innerHTML=d.monthly.length?d.monthly.map(x=>`<div class="bar-col"><div class="bar-track" title="${money(x.revenue)}"><div class="bar bar-height-${Math.min(100,Math.max(2,Math.round(x.revenue/max*100)))}"></div></div><div class="bar-label">${esc(x.month.slice(5))}/${esc(x.month.slice(2,4))}</div></div>`).join(''):'<div class="empty">Нет данных за выбранный период</div>';$('recent').innerHTML=table(['№','Автомобиль','Клиент','Даты','Сумма','Статус'],d.recent.map(x=>`<tr><td>#${x.id}</td><td>${esc(x.carName)}</td><td>${esc(x.customerName)}</td><td>${date(x.startDate)} — ${date(x.endDate)}</td><td>${money(x.totalPrice)}</td><td>${status(x.status)}</td></tr>`))}catch(e){alert(e.message)}}
async function loadFleetCalendar(){
 try{
  const now=new Date(),monthValue=$('calendarMonth').value||now.getFullYear()+'-'+String(now.getMonth()+1).padStart(2,'0');
  $('calendarMonth').value=monthValue;
  const [year,month]=monthValue.split('-').map(Number),first=new Date(year,month-1,1),last=new Date(year,month,0);
  const iso=d=>[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
  const params=new URLSearchParams({from:iso(first),to:iso(last)});
  if($('calendarCar').value)params.set('carId',$('calendarCar').value);
  const d=await api('/admin/fleet-calendar?'+params.toString());
  const selected=$('calendarCar').value;
  $('calendarCar').innerHTML='<option value="">Весь автопарк</option>'+(d.cars||[]).map(c=>'<option value="'+c.id+'">'+esc(c.name)+'</option>').join('');
  $('calendarCar').value=selected;
  $('calendarMetrics').innerHTML=[['Подтверждённые брони',d.summary.confirmed],['Заявки на проверке',d.summary.pending],['Обслуживание',d.summary.maintenance]].map(x=>'<div class="metric"><div class="metric-label">'+x[0]+'</div><div class="metric-value">'+x[1]+'</div></div>').join('');
  const events=[
   ...(d.bookings||[]).map(x=>({...x,kind:'booked',label:x.carName,detail:'#'+x.id+' · '+x.customerName,state:'Занят'})),
   ...(d.pending||[]).map(x=>({...x,kind:'pending',label:x.carName,detail:'#'+x.id+' · '+x.customerName,state:'На проверке'})),
   ...(d.maintenance||[]).map(x=>({...x,kind:'service',label:x.carName,detail:x.type+' · '+x.description,state:'ТО'}))
  ];
  const weekdayOffset=(first.getDay()+6)%7,days=last.getDate(),cells=[];
  const weekdays=['Пн','Вт','Ср','Чт','Пт','Сб','Вс'];
  cells.push(...weekdays.map(x=>'<div class="month-weekday">'+x+'</div>'));
  for(let i=0;i<weekdayOffset;i++)cells.push('<div class="month-day empty-day" aria-hidden="true"></div>');
  for(let day=1;day<=days;day++){
   const key=iso(new Date(year,month-1,day));
   const dayEvents=events.filter(e=>e.startDate<=key&&e.endDate>=key);
   const visible=dayEvents.slice(0,3).map(e=>'<div class="month-event '+e.kind+'" title="'+esc(e.detail)+'">'+esc(e.label)+'</div>').join('');
   const extra=dayEvents.length>3?'<div class="month-more">+'+(dayEvents.length-3)+' ещё</div>':'';
   const todayKey=iso(new Date());
   cells.push('<div class="month-day'+(key===todayKey?' is-today':'')+'"><div class="month-day-number">'+day+'</div>'+visible+extra+'</div>');
  }
  while(cells.length%7)cells.push('<div class="month-day empty-day" aria-hidden="true"></div>');
  $('fleetMonthGrid').innerHTML=cells.join('');
  const rows=events.sort((a,b)=>a.startDate.localeCompare(b.startDate)).map(x=>'<tr><td>'+esc(x.state)+'</td><td>'+esc(x.label)+'</td><td>'+date(x.startDate)+' — '+date(x.endDate)+'</td><td>'+esc(x.detail)+'</td></tr>');
  $('calendarRows').innerHTML=table(['Событие','Автомобиль','Период','Детали'],rows);
 }catch(e){$('calendarRows').textContent=e.message;$('fleetMonthGrid').textContent=e.message}
}
$('calendarPrev')?.addEventListener('click',()=>{const d=new Date($('calendarMonth').value+'-01T00:00:00');d.setMonth(d.getMonth()-1);$('calendarMonth').value=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0');loadFleetCalendar()});
$('calendarNext')?.addEventListener('click',()=>{const d=new Date($('calendarMonth').value+'-01T00:00:00');d.setMonth(d.getMonth()+1);$('calendarMonth').value=d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0');loadFleetCalendar()});
$('calendarMonth')?.addEventListener('change',loadFleetCalendar);
async function loadBookings(){try{const [bookingData,documentData]=await Promise.all([api('/admin/bookings'),api('/admin/documents')]);bookings=bookingData.bookings;documents=documentData.documents||[];renderBookings()}catch(e){alert(e.message)}}
function renderBookings(){
 const q=$('bookingSearch').value.toLowerCase(),st=$('bookingStatus').value;
 const rows=bookings.filter(b=>(!st||(st==='pending_review'?b.reviewStatus==='pending':st==='rejected'?b.reviewStatus==='rejected':b.status===st))&&[b.customerName,b.carName,b.userEmail,b.customerPhone,b.rejectionReason].join(' ').toLowerCase().includes(q));
 $('bookingsTable').innerHTML=table(['№','Клиент','Контакты','Автомобиль','Период','Доп. услуги','Сумма','Статус','Документы','Согласие с договором','Действия'],rows.map(b=>{
  const shown=b.reviewStatus==='pending'?'pending_review':b.reviewStatus==='rejected'?'rejected':b.status;
  const docs=documents.filter(d=>Number(d.bookingId)===Number(b.id));
  const passport=docs.some(d=>d.documentType==='passport'&&d.status==='approved');
  const license=docs.some(d=>d.documentType==='driver_license'&&d.status==='approved');
  const approvedCount=(passport?1:0)+(license?1:0);
  const isPending=b.reviewStatus==='pending'&&b.status==='confirmed';
  const confirmButton=isPending?'<button class="btn small primary" data-action="confirmBooking" data-action-event="click" data-action-args="['+b.id+']" '+(approvedCount===2?'':'disabled title="Сначала одобрите паспорт и водительское удостоверение"')+'>Подтвердить бронь</button>':'';
  return '<tr><td>#'+b.id+'</td><td>'+esc(b.customerName)+'</td><td>'+esc(b.userEmail)+'<br>'+esc(b.customerPhone)+'</td><td>'+esc(b.carName)+'</td><td>'+date(b.startDate)+' — '+date(b.endDate)+'</td><td>'+(b.extras?.length?b.extras.map(x=>esc(x.name)).join(', '):'—')+'</td><td>'+money(b.totalPrice)+'</td><td>'+status(shown)+(isPending?'<br><small>Проверено документов: '+approvedCount+'/2</small>':'')+(b.rejectionReason?'<br><small class="error">Причина: '+esc(b.rejectionReason)+'</small>':'')+'</td><td><button class="btn small" data-action="openBookingDocuments" data-action-event="click" data-action-args="['+b.id+']">Документы ('+docs.length+')</button><br><small>'+ (passport?'Паспорт ✓':'Паспорт —')+' · '+(license?'Права ✓':'Права —')+'</small></td><td>'+(b.contractSignedAt?'<span class="pill approved">Согласие есть</span><br><small>'+esc(b.contractSignerName||'')+'<br>'+new Date(String(b.contractSignedAt).replace(' ','T')+'Z').toLocaleString('ru-RU')+'</small>':'<span class="hint">Не подтверждён</span>')+'</td><td><div class="actions"><button class="btn small" data-action="showBookingHistory" data-action-event="click" data-action-args="['+b.id+']">История</button>'+confirmButton+(isPending?'<button class="btn small danger" data-action="rejectBooking" data-action-event="click" data-action-args="['+b.id+']">Отказать</button>':'')+'<select class="field" data-action="setStatus" data-action-event="change" data-action-args="['+b.id+']" data-action-value="value"><option value="pending_review" '+(shown==='pending_review'?'selected':'')+'>Ожидает проверки</option><option value="confirmed" '+(shown==='confirmed'?'selected':'')+'>Подтверждено</option><option value="completed" '+(b.status==='completed'?'selected':'')+'>Завершено</option><option value="cancelled" '+(b.status==='cancelled'?'selected':'')+'>Отменено</option></select></div></td></tr>';
 }));
}
window.confirmBooking=async id=>{if(!confirm('Подтвердить бронирование №'+id+'? Клиент получит уведомление.'))return;await setStatus(id,'confirmed')};
window.openBookingDocuments=id=>{activate('documents');$('documentBookingFilter').value=String(id);renderDocuments()};
async function setStatus(id,statusValue){try{await api(`/admin/bookings/${id}/status`,{method:'PATCH',body:JSON.stringify({status:statusValue})});await loadBookings()}catch(e){alert(e.message);loadBookings()}}
window.rejectBooking=async id=>{const reason=prompt('Укажите обязательную причину отказа (от 5 до 500 символов):');if(reason===null)return;if(reason.trim().length<5){alert('Причина должна содержать не менее 5 символов');return}if(!confirm('Отклонить заявку №'+id+'? Клиент получит причину отказа.'))return;try{await api('/admin/bookings/'+id+'/reject',{method:'POST',body:JSON.stringify({reason:reason.trim()})});const d=await api('/admin/bookings/'+id+'/alternatives');const options=(d.alternatives||[]).map(x=>x.name+' — '+money(x.pricePerDay)+'/день').join('\\n');alert('Заявка отклонена. Причина отправлена клиенту.\\n\\nДоступные альтернативы на выбранные даты:\\n'+(options||'Подходящих автомобилей сейчас нет'));await loadBookings()}catch(e){alert(e.message);await loadBookings()}};
window.showBookingHistory=async id=>{try{const d=await api('/admin/bookings/'+id+'/history');const labels={pending_review:'Ожидает проверки',pending:'Ожидает проверки',confirmed:'Подтверждено',completed:'Завершено',cancelled:'Отменено',rejected:'Отказано'};const lines=(d.history||[]).map(x=>new Date(x.createdAt.replace(' ','T')+'Z').toLocaleString('ru-RU')+' — '+(labels[x.toStatus]||x.toStatus)+' · '+(x.actorName||x.actorRole)+'\\n'+(x.reason||'')).join('\\n\\n');alert('История заявки №'+id+'\\n\\n'+(lines||'История пока пуста'))}catch(e){alert(e.message)}};
$('bookingSearch').oninput=renderBookings;$('bookingStatus').onchange=renderBookings;
async function loadCars(){try{
 const [carData,alertData]=await Promise.all([api('/admin/cars'),api('/admin/vehicle-documents/alerts?withinDays=60')]);
 cars=carData.cars;renderCars();$('vehicleProfilePanel').classList.add('hidden');
 const alerts=alertData.alerts||[];
 $('vehicleDocumentAlertContent').innerHTML=alerts.length?'<div class="fleet-alert-list">'+alerts.map(a=>'<div class="fleet-alert-item"><b>'+esc(a.carName)+'</b> · '+esc(vehicleDocNames[a.documentType]||a.documentType)+' · '+esc(a.expiresOn)+' · '+(a.daysUntil<0?'<span class="pill rejected">Просрочен на '+Math.abs(a.daysUntil)+' дн.</span>':'<span class="pill pending">Осталось '+a.daysUntil+' дн.</span>')+' <button class="btn small" data-action="viewCarProfile" data-action-event="click" data-action-args="['+a.carId+']">Открыть авто</button></div>').join(''):'<span class="pill confirmed">Нет документов с истекающим сроком в ближайшие 60 дней</span>';
 }catch(e){$('vehicleDocumentAlertContent').textContent=e.message;}}
function renderCars(){
 const q=$('carSearch').value.toLowerCase();
 $('carsTable').innerHTML=table(['Автомобиль','Класс','1–6 дней / сутки','7–13 дней / сутки','От 14 дней / сутки','Трансмиссия','Статус','Действия'],cars.filter(c=>(c.name+' '+c.class).toLowerCase().includes(q)).map(c=>`<tr><td><div class="carname"><img src="${esc(c.imageUrl)}" data-image-fallback="visibility"><div><b>${esc(c.name)}</b><br><span class="sub">${c.year} · ${c.seats} мест</span></div></div></td><td>${esc(c.class)}</td><td>${money(c.pricePerDay)}</td><td>${c.price7To13?money(c.price7To13):'—'}</td><td>${c.price14Plus?money(c.price14Plus):'—'}</td><td>${esc(c.transmission)}</td><td>${c.active?'<span class="pill confirmed">Активен</span>':'<span class="pill">В архиве</span>'}</td><td><div class="actions"><button class="btn small" data-action="viewCarProfile" data-action-event="click" data-action-args='[${c.id}]'>Карточка</button><button class="btn small" data-action="editCar" data-action-event="click" data-action-args='[${c.id}]'>Изменить</button>${c.active?`<button class="btn small danger" data-action="deleteCar" data-action-event="click" data-action-args='[${c.id}]'>В архив</button>`:`<button class="btn small" data-action="restoreCar" data-action-event="click" data-action-args='[${c.id}]'>Восстановить</button>`}</div></td></tr>`));
}
function resetCarForm(){ $('carForm').reset();$('carId').value='';$('carYear').value=new Date().getFullYear();$('carSeats').value=5;$('carTransmission').value='Автомат';$('carActive').checked=true;$('carFormTitle').textContent='Новый автомобиль';$('carError').textContent='';}
function openCarForm(){ $('carFormBox').classList.add('open');$('carFormBox').scrollIntoView({behavior:'smooth',block:'start'}) }
$('addCar').onclick=()=>{resetCarForm();openCarForm()};$('closeCarForm').onclick=$('cancelCar').onclick=()=> $('carFormBox').classList.remove('open');
window.editCar=id=>{const c=cars.find(x=>x.id===id);if(!c)return;resetCarForm();$('carId').value=c.id;$('carName').value=c.name;$('carYear').value=c.year;$('carClass').value=c.class;$('carPrice').value=c.pricePerDay;$('carPrice7To13').value=c.price7To13||'';$('carPrice14Plus').value=c.price14Plus||'';$('carTransmission').value=c.transmission;$('carFuel').value=c.fuel;$('carSeats').value=c.seats;$('carImage').value=c.imageUrl;$('carActive').checked=c.active;$('carFormTitle').textContent='Редактировать автомобиль';openCarForm()};
$('carForm').onsubmit=async e=>{e.preventDefault();const id=$('carId').value,payload={name:$('carName').value,year:+$('carYear').value,class:$('carClass').value,pricePerDay:+$('carPrice').value,price7To13:$('carPrice7To13').value?Number($('carPrice7To13').value):null,price14Plus:$('carPrice14Plus').value?Number($('carPrice14Plus').value):null,transmission:$('carTransmission').value,fuel:$('carFuel').value,seats:+$('carSeats').value,imageUrl:$('carImage').value,active:$('carActive').checked};try{await api(id?`/admin/cars/${id}`:'/admin/cars',{method:id?'PUT':'POST',body:JSON.stringify(payload)});$('carFormBox').classList.remove('open');await loadCars()}catch(e){$('carError').textContent=e.message}};
window.deleteCar=async id=>{if(!confirm('Переместить автомобиль в архив? История бронирований, расходы, ТО и документы сохранятся.'))return;try{await api(`/admin/cars/${id}`,{method:'DELETE'});await loadCars()}catch(e){alert(e.message)}};
window.restoreCar=async id=>{if(!confirm('Вернуть автомобиль в активный автопарк?'))return;try{await api(`/admin/cars/${id}/restore`,{method:'PATCH',body:JSON.stringify({})});await loadCars()}catch(e){alert(e.message)}};
const vehicleDocNames={osago:'ОСАГО',kasko:'КАСКО',sts:'СТС',pts:'ПТС',diagnostic_card:'Диагностическая карта',other:'Другое'};
const fleetStatusNames={free:'Свободен',reserved:'Забронирован',rental:'В аренде',maintenance:'На обслуживании',awaiting_review:'Заявка на проверке',archived:'В архиве'};
function renderVehicleTimeline(){
 const filter=$('vehicleTimelineFilter')?.value||'all',query=($('vehicleTimelineSearch')?.value||'').trim().toLowerCase();
 const labels={booking:'Аренда / бронь',maintenance:'ТО',expense:'Расход',inspection:'Выдача / осмотр',incident:'Инцидент / ремонт'};
 const rows=(window.vehicleProfileTimeline||[]).filter(x=>(filter==='all'||x.kind===filter)&&(!query||[x.title,x.description,x.status,x.date].some(v=>String(v||'').toLowerCase().includes(query))));
 $('vehicleTimelineTable').innerHTML=table(['Дата','Событие','Описание','Сумма / пробег'],rows.map(x=>'<tr><td>'+esc(x.date||'—')+'</td><td>'+esc(labels[x.kind]||x.kind)+' · '+esc(x.title||'')+'</td><td>'+esc(x.description||'—')+(x.status?' · '+esc(x.status):'')+(x.repairActualCost?' · Факт. ремонт: '+money(x.repairActualCost):'')+'</td><td>'+(x.amount?money(x.amount):'')+(x.odometerKm?' · '+Number(x.odometerKm).toLocaleString('ru-RU')+' км':'')+'</td></tr>'));
 if(!rows.length)$('vehicleTimelineTable').innerHTML='<p class="sub">По выбранному фильтру событий нет</p>';
}
$('vehicleTimelineFilter').onchange=renderVehicleTimeline;
$('vehicleTimelineSearch').oninput=renderVehicleTimeline;
window.viewCarProfile=async id=>{
 currentVehicleProfileId=id;$('vehicleProfilePanel').classList.remove('hidden');$('vehicleProfileTitle').textContent='Загрузка карточки автомобиля…';$('vehicleProfileSubtitle').textContent='';$('vehicleProfilePanel').scrollIntoView({behavior:'smooth',block:'start'});
 try{
  const d=await api('/admin/cars/'+id+'/profile'),car=d.car;
  $('vehicleProfileTitle').textContent=car.name+' · '+car.year;
  $('vehicleProfileSubtitle').textContent=car.class+' · '+car.transmission+' · '+car.fuel;
  $('vehicleProfileStatus').textContent=fleetStatusNames[car.fleetStatus]||car.fleetStatus;
  $('vehicleProfileStatus').className='pill '+(car.fleetStatus==='free'?'confirmed':car.fleetStatus==='archived'?'':'pending');
  $('vehicleProfileOdometer').textContent='Последний зафиксированный пробег: '+(car.latestOdometer?car.latestOdometer.toLocaleString('ru-RU')+' км':'нет данных');
  $('vehicleProfileMetrics').innerHTML=[['Брони и аренды',d.summary.bookings],['Выдачи и осмотры',d.summary.inspections||0],['Записи ТО',d.summary.maintenance],['Ремонты',d.summary.repairs||0],['Факт. стоимость ремонтов',money(d.summary.repairActualCost||0)],['Расходы',money(d.summary.expenses)],['Инциденты',d.summary.incidents],['Документы',d.summary.documents]].map(x=>'<div class="metric"><div class="metric-label">'+x[0]+'</div><div class="metric-value">'+x[1]+'</div></div>').join('');
  $('vehicleDocumentsTable').innerHTML=table(['Документ','Номер','Кем выдан','Действует до','Статус','Действия'],d.documents.map(x=>{
   const due=x.expiresOn?date(x.expiresOn):'Без срока',expired=x.status==='active'&&x.daysUntil!==null&&x.daysUntil<0,soon=x.status==='active'&&x.daysUntil!==null&&x.daysUntil<=30;
   return '<tr><td>'+esc(vehicleDocNames[x.documentType]||x.documentType)+'</td><td>'+esc(x.documentNumber||'—')+'</td><td>'+esc(x.issuer||'—')+'</td><td>'+due+(expired?' <span class="pill rejected">Истёк</span>':soon?' <span class="pill pending">Скоро истекает</span>':'')+'</td><td>'+esc(x.status==='active'?'Действует':'В архиве')+'</td><td>'+(x.status==='active'?'<button class="btn small danger" data-action="archiveVehicleDocument" data-action-event="click" data-action-args="['+x.id+']">В архив</button>':'—')+'</td></tr>'
  }));
  window.vehicleProfileTimeline=d.timeline||[];renderVehicleTimeline();
  $('vehicleDocumentResult').textContent='';
 }catch(e){$('vehicleProfileSubtitle').textContent=e.message}
};
window.archiveVehicleDocument=async id=>{if(!confirm('Переместить документ в архив?'))return;try{await api('/admin/vehicle-documents/'+id+'/archive',{method:'PATCH',body:JSON.stringify({})});await viewCarProfile(currentVehicleProfileId)}catch(e){alert(e.message)}};
$('vehicleDocumentForm').addEventListener('submit',async e=>{
 e.preventDefault();$('vehicleDocumentResult').textContent='';
 const payload={documentType:$('vehicleDocumentType').value,documentNumber:$('vehicleDocumentNumber').value.trim(),issuer:$('vehicleDocumentIssuer').value.trim(),issuedOn:$('vehicleDocumentIssued').value||null,expiresOn:$('vehicleDocumentExpires').value||null,notes:$('vehicleDocumentNotes').value.trim()};
 try{await api('/admin/cars/'+currentVehicleProfileId+'/documents',{method:'POST',body:JSON.stringify(payload)});$('vehicleDocumentForm').reset();$('vehicleDocumentResult').textContent='Документ добавлен';await viewCarProfile(currentVehicleProfileId)}catch(err){$('vehicleDocumentResult').textContent=err.message}
});
$('closeVehicleProfile').onclick=()=>{$('vehicleProfilePanel').classList.add('hidden');currentVehicleProfileId=null};

async function loadDocuments(){
 try{
  const [docs,settings]=await Promise.all([api('/admin/documents'),api('/admin/settings/document-verification')]);
  documents=docs.documents||[];
  $('requireApprovedDocuments').checked=!!settings.requireApprovedDocuments;
  renderDocuments();
 }catch(e){$('documentRequirementMessage').textContent=e.message}
}
$('requireApprovedDocuments').onchange=async()=>{
 const required=$('requireApprovedDocuments').checked;
 $('documentRequirementMessage').textContent='';
 try{await api('/admin/settings/document-verification',{method:'PUT',body:JSON.stringify({required})});$('documentRequirementMessage').textContent=required?'Проверка перед оплатой и выдачей включена':'Обязательная проверка отключена'}
 catch(e){$('requireApprovedDocuments').checked=!required;$('documentRequirementMessage').textContent=e.message}
};
function renderDocuments(){
 const st=$('documentStatus').value,bookingFilter=$('documentBookingFilter').value.trim();
 const rows=documents.filter(d=>(!st||d.status===st)&&(!bookingFilter||String(d.bookingId)===bookingFilter));
 $('documentsTable').innerHTML=table(['№','Клиент','Бронирование','Тип','Файл','Статус','Решение'],rows.map(d=>'<tr><td>#'+d.id+'</td><td>'+esc(d.customerName)+'<br><span class="sub">'+esc(d.startDate)+' — '+esc(d.endDate)+'</span></td><td>#'+d.bookingId+'</td><td>'+(d.documentType==='passport'?'Паспорт':'Водительское удостоверение')+'</td><td><button class="btn small" data-action="openDocument" data-action-event="click" data-action-args="['+d.id+']">'+esc(d.originalName)+'</button></td><td>'+status(d.status)+'</td><td>'+(d.status==='pending'?'<div class="actions"><button class="btn small" data-action="reviewDocument" data-action-event="click" data-action-args="['+d.id+',\'approved\']">Одобрить</button><button class="btn small danger" data-action="reviewDocument" data-action-event="click" data-action-args="['+d.id+',\'rejected\']">Отклонить</button></div>':esc(d.reviewNote||'—'))+'</td></tr>').join(''));
}
let activeDocumentUrl=null;
window.openDocument=async id=>{
 try{
  const r=await fetch('/api/admin/documents/'+id+'/file',{headers:{'X-TopAvto-Portal':'staff'}});
  if(!r.ok){let detail='Не удалось открыть документ';try{detail=(await r.json()).error||detail}catch{}throw new Error(detail)}
  const blob=await r.blob();
  if(!['application/pdf','image/jpeg','image/png'].includes(blob.type))throw new Error('Формат документа не поддерживает предпросмотр');
  if(activeDocumentUrl)URL.revokeObjectURL(activeDocumentUrl);
  activeDocumentUrl=URL.createObjectURL(blob);
  const doc=documents.find(x=>Number(x.id)===Number(id));
  $('documentPreviewTitle').textContent=(doc?.documentType==='passport'?'Паспорт':doc?.documentType==='driver_license'?'Водительское удостоверение':'Документ')+' · бронь №'+(doc?.bookingId||'');
  $('documentPreviewFrame').src=activeDocumentUrl;
  $('documentPreviewDialog').showModal();
 }catch(e){alert(e.message)}
};
$('closeDocumentPreview').addEventListener('click',()=>{$('documentPreviewDialog').close();$('documentPreviewFrame').src='about:blank';if(activeDocumentUrl){URL.revokeObjectURL(activeDocumentUrl);activeDocumentUrl=null}});
$('documentPreviewDialog').addEventListener('click',event=>{if(event.target===$('documentPreviewDialog'))$('closeDocumentPreview').click()});
window.reviewDocument=async(id,statusValue)=>{const note=statusValue==='rejected'?prompt('Причина отклонения (будет видна клиенту):')||'Документ отклонён.':'';try{await api('/admin/documents/'+id+'/review',{method:'PATCH',body:JSON.stringify({status:statusValue,note})});await loadDocuments()}catch(e){alert(e.message)}};
$('documentStatus').onchange=renderDocuments;$('documentBookingFilter').oninput=renderDocuments;
async function downloadBackup(){
 try{
  const response=await fetch('/api/admin/backup',{headers:{'X-TopAvto-Portal':'staff'}});
  if(!response.ok){const data=await response.json().catch(()=>({}));throw Error(data.error||'Не удалось создать резервную копию')}
  const blob=await response.blob(),url=URL.createObjectURL(blob),link=document.createElement('a');
  link.href=url;link.download='topavto-backup-'+new Date().toISOString().slice(0,10)+'.tar.gz';document.body.appendChild(link);link.click();link.remove();URL.revokeObjectURL(url);
 }catch(error){alert(error.message)}
}
function auditParams(){
 const params=new URLSearchParams();
 const fields={from:'auditFrom',to:'auditTo',actorRole:'auditRole',action:'auditAction',entityType:'auditEntityType',search:'auditSearch'};
 for(const [key,id] of Object.entries(fields)){const value=$(id)?.value?.trim();if(value)params.set(key,value)}
 return params;
}
async function loadAudit(){
 try{
  const params=auditParams();params.set('limit','500');
  const d=await api('/admin/audit?'+params.toString());
  const actions={ 'staff.create':'Создание сотрудника','staff.role.update':'Изменение роли','staff.status.update':'Статус учётной записи','promo.create':'Создание промокода','promo.active.update':'Статус промокода','extra.create':'Создание услуги','extra.active.update':'Статус услуги','tariff.create':'Создание тарифа','tariff.active.update':'Статус тарифа','expense.create':'Добавление расхода','maintenance.create':'Планирование ТО','maintenance.status.update':'Статус ТО','booking.create':'Создание брони','booking.cancel':'Отмена брони','booking.status.update':'Статус брони','booking.cancellation_request.create':'Запрос на отмену брони','booking.cancellation_request.status':'Решение по запросу отмены','penalty.create':'Доп. начисление','penalty.status.update':'Статус начисления','vehicle.inspection':'Осмотр автомобиля','incident.create':'Регистрация инцидента','incident.status.update':'Статус инцидента','loyalty.settings.update':'Настройки лояльности','backup.download':'Скачивание бэкапа','documents.requirement.update':'Требование проверки документов','document.review':'Решение по документу','auth.password.change':'Смена пароля','payment.refund.request':'Запрос возврата','payment.refund.status':'Статус возврата','deposit.create':'Создание залога','deposit.status.update':'Статус залога' };
  $('auditSummary').textContent='Найдено событий: '+d.total+'. Показано: '+(d.events||[]).length+'.';
  $('auditRows').innerHTML=table(['Дата','Сотрудник','Роль','Действие','Объект','Детали'],(d.events||[]).map(e=>'<tr><td>'+esc(e.createdAt)+'</td><td>'+(e.actorUserId?'#'+e.actorUserId+' · '+esc(e.actorName):'Система')+'</td><td>'+esc(({owner:'Владелец',manager:'Управляющий',admin:'Владелец'}[e.actorRole]||e.actorRole))+'</td><td>'+esc(actions[e.action]||e.action)+'</td><td>'+esc(e.entityType)+' '+esc(e.entityId)+'</td><td><small>'+esc(JSON.stringify(e.details||{}))+'</small></td></tr>'));
 }catch(e){$('auditRows').textContent=e.message;$('auditSummary').textContent='Не удалось загрузить журнал'}
}
window.exportAuditCsv=async()=>{
 try{
  const response=await fetch(API+'/admin/audit/export?'+auditParams().toString(),{headers:{'X-TopAvto-Portal':'staff'}});
  if(!response.ok){const data=await response.json().catch(()=>({}));throw new Error(data.error||'Не удалось экспортировать журнал')}
  const blob=await response.blob(),url=URL.createObjectURL(blob),link=document.createElement('a');
  link.href=url;link.download='topavto-audit-'+new Date().toISOString().slice(0,10)+'.csv';
  document.body.appendChild(link);link.click();link.remove();URL.revokeObjectURL(url);
 }catch(e){alert(e.message)}
};
async function loadExtras(){
 try{
  const d=await api('/admin/extras');
  $('extraRows').innerHTML=table(['Услуга','Код','Тариф','Стоимость','Статус'],(d.extras||[]).map(x=>`<tr><td><b>${esc(x.name)}</b><br><small>${esc(x.description||'')}</small></td><td>${esc(x.code)}</td><td>${x.priceType==='daily'?'За сутки':'Разово'}</td><td>${money(x.price)}</td><td><label class="admin-js-style-2"><input type="checkbox" ${x.active?'checked':''} data-action="setExtraActive" data-action-event="change" data-action-args='[${x.id}]' data-action-value="checked"> ${x.active?'Активна':'Отключена'}</label></td></tr>`));
 }catch(e){$('extraRows').textContent=e.message}
}
window.setExtraActive=async(id,active)=>{
 try{await api('/admin/extras/'+id,{method:'PATCH',body:JSON.stringify({active})});await loadExtras()}
 catch(e){alert(e.message);await loadExtras()}
};
$('extraForm').onsubmit=async e=>{
 e.preventDefault();$('extraMessage').textContent='';
 const payload={code:$('extraCode').value.trim().toUpperCase(),name:$('extraName').value.trim(),description:$('extraDescription').value.trim(),priceType:$('extraPriceType').value,price:Number($('extraPrice').value),active:true};
 try{await api('/admin/extras',{method:'POST',body:JSON.stringify(payload)});$('extraForm').reset();$('extraMessage').textContent='Услуга добавлена';await loadExtras()}
 catch(err){$('extraMessage').textContent=err.message}
};
async function loadPromos(){
 try{
  const d=await api('/admin/promos');
  $('promoRows').innerHTML=table(['Код','Скидка','Использовано','Период','Статус'],(d.promos||[]).map(p=>`<tr><td><b>${esc(p.code)}</b></td><td>${p.discountType==='percent'?p.discountValue+'%':money(p.discountValue)}</td><td>${p.usedCount}${p.maxUses===null?'':' / '+p.maxUses}</td><td>${esc(p.startsAt||'Сразу')} — ${esc(p.endsAt||'Без срока')}</td><td><label class="admin-js-style-2"><input type="checkbox" ${p.active?'checked':''} data-action="setPromoActive" data-action-event="change" data-action-args='[${p.id}]' data-action-value="checked"> ${p.active?'Активен':'Отключён'}</label></td></tr>`));
 }catch(e){$('promoRows').textContent=e.message}
}
window.setPromoActive=async(id,active)=>{
 try{await api('/admin/promos/'+id,{method:'PATCH',body:JSON.stringify({active})});await loadPromos()}
 catch(e){alert(e.message);await loadPromos()}
};
$('promoForm').onsubmit=async e=>{
 e.preventDefault();$('promoMessage').textContent='';
 const payload={code:$('promoCodeAdmin').value.trim().toUpperCase(),discountType:$('promoDiscountType').value,discountValue:Number($('promoDiscountValue').value),maxUses:$('promoMaxUses').value===''?null:Number($('promoMaxUses').value),startsAt:$('promoStartsAt').value||null,endsAt:$('promoEndsAt').value||null,active:true};
 try{await api('/admin/promos',{method:'POST',body:JSON.stringify(payload)});$('promoForm').reset();$('promoMessage').textContent='Промокод создан';await loadPromos()}
 catch(err){$('promoMessage').textContent=err.message}
};
const staffRoleNames={owner:'Владелец',manager:'Управляющий'};
async function loadStaff(){
 try{
  const d=await api('/admin/staff');
  $('staffRows').innerHTML=table(['Сотрудник','Email','Телефон','Статус аккаунта','Тип аккаунта'],(d.staff||[]).map(s=>{
   const protectedLabel=s.isProtected?'<small class="sub">Основной аккаунт владельца · пароль управляется в Render</small>':'';
   const statusControl=s.isProtected?'—':'<button class="btn '+(s.isActive?'danger':'primary')+' admin-js-style-3" data-action="toggleStaffStatus" data-action-event="click" data-action-args="['+s.id+','+(!s.isActive)+']">'+(s.isActive?'Отключить':'Включить')+'</button>';
   const roleControl=s.isProtected?'<b>Владелец</b>':'<select class="field admin-js-style-4" data-action="changeStaffRole" data-action-event="change" data-action-args="['+s.id+']" data-action-value="value"><option value="owner" '+(s.staffRole==='owner'?'selected':'')+'>Владелец</option><option value="manager" '+(s.staffRole==='manager'?'selected':'')+'>Управляющий</option></select>';
   return '<tr><td><b>'+esc(s.name)+'</b>'+protectedLabel+'</td><td>'+esc(s.email)+'</td><td>'+esc(s.phone||'—')+'</td><td><span class="pill '+(s.isActive?'confirmed':'cancelled')+'">'+(s.isActive?'Активен':'Отключён')+'</span><br>'+statusControl+'</td><td>'+roleControl+'</td></tr>';
  }));
 }catch(e){$('staffRows').textContent=e.message}
}
window.toggleStaffStatus=async(id,active)=>{
 if(!confirm((active?'Восстановить':'Отключить')+' этот рабочий аккаунт? Все его текущие сессии будут отозваны.')){await loadStaff();return}
 try{await api('/admin/staff/'+id+'/status',{method:'PATCH',body:JSON.stringify({active})});await loadStaff()}
 catch(e){alert(e.message);await loadStaff()}
};
window.changeStaffRole=async(id,value)=>{
 if(!confirm('Изменить тип аккаунта? Все его текущие сессии будут отозваны. Права после смены останутся полными.')){await loadStaff();return}
 try{await api('/admin/staff/'+id+'/role',{method:'PATCH',body:JSON.stringify({staffRole:value})});await loadStaff()}
 catch(e){alert(e.message);await loadStaff()}
};
$('staffForm').onsubmit=async e=>{
 e.preventDefault();$('staffMessage').textContent='';
 const payload={name:$('staffName').value.trim(),email:$('staffEmail').value.trim(),phone:$('staffPhone').value.trim(),password:$('staffPassword').value,staffRole:$('staffRole').value};
 try{await api('/admin/staff',{method:'POST',body:JSON.stringify(payload)});$('staffForm').reset();$('staffMessage').textContent='Аккаунт создан. При первом входе нужно заменить временный пароль.';await loadStaff()}
 catch(err){$('staffMessage').textContent=err.message}
};
async function loadCustomers(){try{customers=(await api('/admin/customers?search='+encodeURIComponent($('customerSearch').value)+'&segment='+encodeURIComponent($('customerSegment').value))).customers;renderCustomers()}catch(e){alert(e.message)}}
function customerLifecycle(c){if(c.completedBookings>=3||c.completedRevenue>=100000)return 'VIP';if(c.completedBookings>=1&&c.lastCompletedRentalAt&&new Date(c.lastCompletedRentalAt+'T00:00:00')<new Date(Date.now()-90*86400000))return 'Неактивный';if(c.completedBookings>=2)return 'Постоянный';if(c.completedBookings===1)return 'Повторный потенциал';return 'Без завершённых аренд'}
function renderCustomers(){$('customersTable').innerHTML=table(['Клиент','Контакты','Регистрация','Завершено аренд','Последняя аренда','Сегмент','Бонусы','Оборот','Последняя активность','Карточка'],customers.map(c=>`<tr><td><b>${esc(c.name)}</b></td><td>${esc(c.phone||'—')}<br><small>${esc(c.email)}</small></td><td>${date(c.createdAt.slice(0,10))}</td><td>${c.completedBookings||0}</td><td>${c.lastCompletedRentalAt?date(c.lastCompletedRentalAt):'—'}</td><td><span class="pill">${customerLifecycle(c)}</span></td><td>${Number(c.loyaltyPoints||0).toLocaleString('ru-RU')}</td><td>${money(c.spent)}</td><td>${c.lastBookingAt?new Date(c.lastBookingAt.replace(' ','T')+'Z').toLocaleDateString('ru-RU'):'—'}</td><td><button class="btn small" data-action="showCustomerDetails" data-action-event="click" data-action-args='[${c.id}]'>Открыть</button></td></tr>`))}
const customerDateTime=value=>value?new Date(value.replace(' ','T')+'Z').toLocaleString('ru-RU'):'—';
const customerStatus=value=>({pending:'Ожидает проверки',approved:'Одобрен',rejected:'Отклонён',confirmed:'Подтверждено',completed:'Завершено',cancelled:'Отменено',paid:'Оплачено',refunded:'Возврат',failed:'Ошибка оплаты'}[value]||value||'—');
window.showCustomerDetails=async id=>{
 try{
  const d=await api('/admin/customers/'+id),c=d.customer,s=d.stats;
  $('customerDetailTitle').textContent=c.name;
  $('customerDetailContact').textContent=[c.phone,c.email,'Клиент с '+date(c.createdAt.slice(0,10))].filter(Boolean).join(' · ');
  $('customerDetailStats').innerHTML=[['Всего заявок',s.totalBookings],['Завершено',s.completedBookings],['Активно',s.activeBookings],['На проверке',s.pendingBookings],['Оборот',money(s.rentalVolume)],['Фактически оплачено',money(s.paidAmount)],['Возвраты вовремя',s.onTimeReturns||0],['Просроченные возвраты',s.lateReturns||0],['Возвраты без акта',s.returnsWithoutInspection||0],['Бонусный баланс',Number(c.loyaltyPoints||0).toLocaleString('ru-RU')],['Непрочитанные уведомления',d.unreadNotifications]].map(x=>`<div class="metric"><div class="metric-label">${x[0]}</div><div class="metric-value">${x[1]}</div></div>`).join('');
  $('customerProfileDocuments').innerHTML=d.documents.profile.length?d.documents.profile.map(x=>`<div class="customer-document-row"><b>${x.documentType==='passport'?'Паспорт':'Водительское удостоверение'}</b><span class="pill approved">Сохранён в профиле</span><small>${customerDateTime(x.createdAt)}</small></div>`).join(''):'<div class="empty">Документы профиля не сохранены</div>';
  $('customerLoyalty').innerHTML=d.loyalty.length?table(['Операция','Баллы','Баланс','Дата'],d.loyalty.map(x=>`<tr><td>${({earn:'Начисление',redeem:'Списание',refund:'Возврат'})[x.eventType]||esc(x.eventType)}</td><td>${x.points>0?'+':''}${x.points}</td><td>${x.balanceAfter}</td><td>${customerDateTime(x.createdAt)}</td></tr>`)):'<div class="empty">Операций по бонусам пока нет</div>';
  $('customerBookingHistory').innerHTML=table(['№','Автомобиль','Период','Сумма','Статус','Оплата','Оплачено','Дата заявки'],d.bookings.map(b=>`<tr><td>#${b.id}</td><td>${esc(b.carName)}</td><td>${date(b.startDate)} — ${date(b.endDate)}</td><td>${money(b.totalPrice)}</td><td>${status(b.reviewStatus==='pending'?'pending_review':b.reviewStatus==='rejected'?'rejected':b.status)}${b.rejectionReason?'<br><small class="error">'+esc(b.rejectionReason)+'</small>':''}</td><td>${customerStatus(b.paymentStatus)}</td><td>${money(b.paidAmount)}</td><td>${customerDateTime(b.createdAt)}</td></tr>`));
  $('customerBookingDocuments').innerHTML=d.documents.history.length?table(['Тип','Заявка','Дата аренды','Статус','Комментарий'],d.documents.history.map(x=>`<tr><td>${x.documentType==='passport'?'Паспорт':'Водительское удостоверение'}</td><td>#${x.bookingId}</td><td>${date(x.startDate)}</td><td>${customerStatus(x.status)}</td><td>${esc(x.reviewNote||'—')}</td></tr>`)):'<div class="empty">Проверок документов по заявкам пока нет</div>';
  $('customerNotesList').innerHTML=(d.contactHistory||[]).length?d.contactHistory.map(x=>'<article class="customer-note"><div><b>'+esc(x.type==='offer'?'Предложение в кабинете клиента':'Заметка сотрудника')+'</b><small>'+customerDateTime(x.createdAt)+' · '+esc(x.actorName||'Сотрудник')+'</small></div><p>'+esc(x.title||'')+'</p></article>').join(''):'<div class="empty">История пока пуста. Добавляйте заметки после звонков и переписки.</div>';
  $('customerNoteForm').reset();$('customerNoteResult').textContent='';$('customerNoteForm').dataset.customerId=c.id;
  $('customerOfferId').value=c.id;$('customerOfferForm').reset();$('customerOfferId').value=c.id;$('customerOfferResult').textContent='';
  $('customerDetail').classList.remove('hidden');document.body.classList.add('customer-modal-open');
 }catch(e){alert(e.message)}
};
window.closeCustomerDetails=()=>{$('customerDetail').classList.add('hidden');document.body.classList.remove('customer-modal-open')};
$('customerNoteForm').addEventListener('submit',async e=>{e.preventDefault();const id=$('customerNoteForm').dataset.customerId,note=$('customerNoteText').value.trim();$('customerNoteResult').textContent='Сохраняем…';try{await api('/admin/customers/'+id+'/notes',{method:'POST',body:JSON.stringify({note})});const d=await api('/admin/customers/'+id);$('customerNotesList').innerHTML=(d.contactHistory||[]).map(x=>'<article class="customer-note"><div><b>'+esc(x.type==='offer'?'Предложение в кабинете клиента':'Заметка сотрудника')+'</b><small>'+customerDateTime(x.createdAt)+' · '+esc(x.actorName||'Сотрудник')+'</small></div><p>'+esc(x.title||'')+'</p></article>').join('')||'<div class="empty">История пока пуста</div>';$('customerNoteForm').reset();$('customerNoteResult').textContent='Заметка добавлена'}catch(err){$('customerNoteResult').textContent=err.message}});
$('customerOfferForm').addEventListener('submit',async e=>{e.preventDefault();const id=$('customerOfferId').value;$('customerOfferResult').textContent='Отправляем…';try{await api('/admin/customers/'+id+'/offer',{method:'POST',body:JSON.stringify({title:$('customerOfferTitle').value.trim(),message:$('customerOfferMessage').value.trim()})});const detail=await api('/admin/customers/'+id);$('customerNotesList').innerHTML=(detail.contactHistory||[]).map(x=>'<article class="customer-note"><div><b>'+esc(x.type==='offer'?'Предложение в кабинете клиента':'Заметка сотрудника')+'</b><small>'+customerDateTime(x.createdAt)+' · '+esc(x.actorName||'Сотрудник')+'</small></div><p>'+esc(x.title||'')+'</p></article>').join('')||'<div class="empty">История пока пуста</div>';$('customerOfferForm').reset();$('customerOfferId').value=id;$('customerOfferResult').textContent='Предложение появилось в кабинете клиента'}catch(err){$('customerOfferResult').textContent=err.message}});
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&!$('customerDetail').classList.contains('hidden'))window.closeCustomerDetails()});
let searchTimer;$('customerSearch').oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(loadCustomers,250)};$('customerSegment').onchange=loadCustomers;


async function loadFollowups(){
 try{
  const q=encodeURIComponent(($('followupSearch')?.value||'').trim());
  followupCustomers=(await api('/admin/customers?segment=at_risk&search='+q)).customers||[];
  const totalRevenue=followupCustomers.reduce((sum,c)=>sum+Number(c.completedRevenue||0),0);
  $('followupMetrics').innerHTML=[['Требуют внимания',followupCustomers.length],['Завершённых аренд',followupCustomers.reduce((sum,c)=>sum+Number(c.completedBookings||0),0)],['Исторический оборот',money(totalRevenue)]].map(x=>'<div class="metric"><div class="metric-label">'+x[0]+'</div><div class="metric-value">'+x[1]+'</div></div>').join('');
  $('followupsTable').innerHTML=table(['Клиент','Контакты','Последняя аренда','Прошло дней','Аренд','Оборот','Связаться','Карточка'],followupCustomers.map(c=>{
   const last=c.lastCompletedRentalAt?new Date(c.lastCompletedRentalAt+'T00:00:00'):null;
   const days=last?Math.max(0,Math.floor((new Date(new Date().toDateString())-last)/86400000)):'—';
   const phone=String(c.phone||'').replace(/[^+\d]/g,'');
   const waDigits=String(c.phone||'').replace(/\D/g,'').replace(/^8(?=\d{10}$)/,'7');
   const links=[];
   if(phone)links.push('<a class="btn small" href="tel:'+esc(phone)+'">Позвонить</a>');
   if(c.email)links.push('<a class="btn small" href="mailto:'+encodeURIComponent(c.email)+'">Email</a>');
   if(waDigits.length===10)waDigits='7'+waDigits;else if(waDigits.length===11&&waDigits[0]==='8')waDigits='7'+waDigits.slice(1);if(waDigits.length===11&&waDigits[0]==='7')links.push('<a class="btn small" href="https://wa.me/'+encodeURIComponent(waDigits)+'" target="_blank" rel="noopener">WhatsApp</a>');
   return '<tr><td><b>'+esc(c.name)+'</b></td><td>'+esc(c.phone||'—')+'<br><small>'+esc(c.email||'')+'</small></td><td>'+date(c.lastCompletedRentalAt)+'</td><td><span class="pill">'+days+'</span></td><td>'+Number(c.completedBookings||0)+'</td><td>'+money(c.completedRevenue)+'</td><td><div class="actions">'+(links.join('')||'—')+'</div></td><td><button class="btn small" data-action="showCustomerDetails" data-action-event="click" data-action-args="['+c.id+']">Открыть CRM</button></td></tr>';
  }));
 }catch(e){$('followupsTable').innerHTML='<div class="empty">'+esc(e.message)+'</div>'}
}
let followupSearchTimer;
$('followupSearch').addEventListener('input',()=>{clearTimeout(followupSearchTimer);followupSearchTimer=setTimeout(loadFollowups,250)});
window.loadFollowups=loadFollowups;

function financeDateRange(){
 const now=new Date(),iso=d=>[d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-');
 if(!$('financeFrom').value){const first=new Date(now.getFullYear(),now.getMonth(),1);$('financeFrom').value=iso(first)}
 if(!$('financeTo').value)$('financeTo').value=iso(now);
 return {from:$('financeFrom').value,to:$('financeTo').value};
}
const financeStatus=s=>({pending:'Ожидает оплаты',paid:'Оплачено',failed:'Ошибка',refunded:'Возвращено',requested:'Запрошен',approved:'Согласован',rejected:'Отклонён',processed:'Выполнен',awaiting:'Ожидает внесения',held:'На удержании',returned:'Возвращён',retained:'Удержан',unpaid:'Не оплачен',waived:'Списан'}[s]||s);
async function loadFinance(){
 try{
  if(!$('financeExpenseDate').value)$('financeExpenseDate').value=new Date().toISOString().slice(0,10);
  const range=financeDateRange(),query=new URLSearchParams(range).toString();
  const [summary,payments,refunds,penalties,expenses,profitability,deposits,bookingData,carData,reconciliation]=await Promise.all([
   api('/admin/finance-summary?'+query),api('/admin/payments'),api('/admin/refunds'),api('/admin/penalties'),
   api('/admin/expenses?'+query),api('/admin/fleet-profitability?'+query),api('/admin/deposits'),
   api('/admin/bookings'),api('/admin/cars'),api('/admin/finance-reconciliation?'+query)
  ]);
  const x=summary,dep=x.deposits||{};
  $('financeReconciliationPeriod').textContent=range.from+' — '+range.to;
  $('financeReconciliationMetrics').innerHTML=reconciliation.alerts.map(a=>'<div class="metric"><div class="metric-label">'+esc(a.title)+'</div><div class="metric-value">'+a.count+'</div><div class="metric-note">'+money(a.amount)+' · требуется внимания</div></div>').join('');
  const reconciliationRows=reconciliation.alerts.flatMap(a=>a.items.map(item=>'<tr><td>'+esc(a.title)+'</td><td>#'+esc(item.id)+'</td><td>#'+esc(item.bookingId)+'</td><td>'+money(item.amount)+'</td><td>'+esc(item.issues||item.status||item.reason||item.note||'Проверить операцию')+'</td></tr>'));
  $('financeReconciliationRows').innerHTML=table(['Проблема','ID записи','Бронь','Сумма','Комментарий'],reconciliationRows.length?reconciliationRows:['<tr><td colspan="5">За выбранный период незакрытых операций не обнаружено</td></tr>']);

  $('financeMetrics').innerHTML=[
   ['Платежи',money(x.payments),'Поступления по аренде и услугам'],
   ['Возвраты',money(x.refunds),'Фактически проведённые'],
   ['Чистые поступления',money(x.netRevenue),'С учётом оплаченных начислений'],
   ['Расходы',money(x.totalExpenses),'ТО и прочие расходы'],
   ['Операционный результат',money(x.operatingResult),'Поступления минус расходы'],
   ['Залоги на удержании',money(dep.held),'Отдельно от выручки']
  ].map(v=>'<div class="metric"><div class="metric-label">'+v[0]+'</div><div class="metric-value">'+v[1]+'</div><div class="metric-note">'+v[2]+'</div></div>').join('');
  $('financePayments').innerHTML=table(['№ платежа','Бронь','Клиент','Автомобиль','Провайдер','Сумма','Возвращено','Статус','Действие'],(payments.payments||[]).map(p=>'<tr><td>#'+p.id+'</td><td>#'+p.bookingId+'</td><td>'+esc(p.customerName)+'</td><td>'+esc(p.carName)+'</td><td>'+esc(p.provider)+'</td><td>'+money(p.amount)+'</td><td>'+money(p.refundedAmount)+'</td><td>'+financeStatus(p.status)+'</td><td>'+(p.refundableAmount>0&&p.status==='paid'?'<button class="btn small" data-action="requestPaymentRefund" data-action-event="click" data-action-args="['+p.id+']">Запросить возврат</button>':'—')+'</td></tr>'));
  $('financeRefunds').innerHTML=table(['№','Платёж','Бронь','Клиент','Сумма','Причина','Статус','Действия'],(refunds.refunds||[]).map(r=>{
   const actions=r.status==='requested'?'<button class="btn small" data-action="reviewRefund" data-action-event="click" data-action-args="[ '+r.id+',&quot;approved&quot; ]">Согласовать</button> <button class="btn small danger" data-action="reviewRefund" data-action-event="click" data-action-args="[ '+r.id+',&quot;rejected&quot; ]">Отклонить</button>':r.status==='approved'?'<button class="btn small primary" data-action="reviewRefund" data-action-event="click" data-action-args="[ '+r.id+',&quot;processed&quot; ]">Зафиксировать возврат</button>':'—';
   return '<tr><td>#'+r.id+'</td><td>#'+r.paymentId+'</td><td>#'+r.bookingId+'</td><td>'+esc(r.customerName)+'</td><td>'+money(r.amount)+'</td><td>'+esc(r.reason)+'</td><td>'+financeStatus(r.status)+'</td><td>'+actions+'</td></tr>';
  }));
  const depositOptions=(bookingData.bookings||[]).filter(b=>b.status==='confirmed'&&b.reviewStatus==='approved');
  $('depositBooking').innerHTML='<option value="">Выберите бронь</option>'+depositOptions.map(b=>'<option value="'+b.id+'">#'+b.id+' · '+esc(b.customerName)+' · '+esc(b.carName)+'</option>').join('');
  $('financePenaltyBooking').innerHTML='<option value="">Выберите бронь</option>'+(bookingData.bookings||[]).map(b=>'<option value="'+b.id+'">#'+b.id+' · '+esc(b.customerName)+' · '+esc(b.carName)+'</option>').join('');
  $('financeDeposits').innerHTML=table(['№ залога','Бронь','Клиент','Автомобиль','Период','Сумма','Статус','Действие'],(deposits.deposits||[]).map(d=>{
   let action='—';
   if(d.status==='awaiting')action='<button class="btn small primary" data-action="updateDepositStatus" data-action-event="click" data-action-args="[ '+d.id+',&quot;held&quot; ]">Отметить полученным</button>';
   if(d.status==='held')action='<button class="btn small" data-action="updateDepositStatus" data-action-event="click" data-action-args="[ '+d.id+',&quot;returned&quot; ]">Вернуть</button> <button class="btn small danger" data-action="updateDepositStatus" data-action-event="click" data-action-args="[ '+d.id+',&quot;retained&quot; ]">Удержать</button>';
   return '<tr><td>#'+d.id+'</td><td>#'+d.bookingId+'</td><td>'+esc(d.customerName)+'</td><td>'+esc(d.carName)+'</td><td>'+date(d.startDate)+' — '+date(d.endDate)+'</td><td>'+money(d.amount)+'</td><td>'+financeStatus(d.status)+'</td><td>'+action+'</td></tr>';
  }));
  $('financePenalties').innerHTML=table(['№','Бронь','Клиент','Автомобиль','Причина','Сумма','Статус','Изменить'],(penalties.penalties||[]).map(p=>'<tr><td>#'+p.id+'</td><td>#'+p.booking_id+'</td><td>'+esc(p.customerName)+'</td><td>'+esc(p.carName)+'</td><td>'+esc(p.reason)+'</td><td>'+money(p.amount)+'</td><td>'+financeStatus(p.status)+'</td><td><select class="field" data-action="setPenaltyStatus" data-action-event="change" data-action-args="['+p.id+']" data-action-value="value"><option value="unpaid" '+(p.status==='unpaid'?'selected':'')+'>Не оплачен</option><option value="paid" '+(p.status==='paid'?'selected':'')+'>Оплачен</option><option value="waived" '+(p.status==='waived'?'selected':'')+'>Списан</option></select></td></tr>'));
  const category={fuel:'Топливо',insurance:'Страхование',wash:'Мойка',tax:'Налог',parking:'Парковка',fine:'Штраф',other:'Другое'};
  $('financeExpenses').innerHTML=table(['Дата','Автомобиль','Категория','Описание','Сумма'],(expenses.expenses||[]).map(e=>'<tr><td>'+date(e.expenseDate)+'</td><td>'+esc(e.carName)+'</td><td>'+category[e.category]+'</td><td>'+esc(e.description)+'</td><td>'+money(e.amount)+'</td></tr>'));
  $('financeExpenseCar').innerHTML='<option value="">Выберите автомобиль</option>'+(carData.cars||[]).map(car=>'<option value="'+car.id+'">'+esc(car.name)+'</option>').join('');
  $('financeProfitability').innerHTML=table(['Автомобиль','Занято, дней','Загрузка, %','Оплаченная выручка','ТО','Прочие расходы','Всего расходов','Результат'],(profitability.items||[]).map(v=>'<tr><td>'+esc(v.carName)+'</td><td>'+Number(v.bookedDays||0)+'</td><td>'+Number(v.utilizationPct||0).toLocaleString('ru-RU',{maximumFractionDigits:1})+'%</td><td>'+money(v.paidRevenue)+'</td><td>'+money(v.maintenanceExpenses)+'</td><td>'+money(v.otherExpenses)+'</td><td>'+money(v.totalExpenses)+'</td><td><b>'+money(v.netProfit)+'</b></td></tr>'));
 }catch(e){alert(e.message)}
}
window.requestPaymentRefund=async id=>{
 const amount=Number(prompt('Сумма возврата, ₽:'));if(!Number.isInteger(amount)||amount<=0)return;
 const reason=prompt('Причина возврата:');if(!reason||reason.trim().length<3)return alert('Укажите причину не короче 3 символов');
 try{await api('/admin/payments/'+id+'/refunds',{method:'POST',body:JSON.stringify({amount,reason:reason.trim()})});alert('Запрос создан. Деньги не возвращаются автоматически — сначала требуется согласование и проведение у провайдера.');await loadFinance()}catch(e){alert(e.message)}
};
window.reviewRefund=async(id,status)=>{
 let providerRefundId;
 if(status==='processed'){providerRefundId=prompt('Введите ID фактически выполненной операции возврата у платёжного провайдера:');if(!providerRefundId)return}
 if(!confirm(({approved:'Согласовать возврат?',rejected:'Отклонить запрос возврата?',processed:'Подтвердить, что возврат уже выполнен у провайдера?'}[status])))return;
 try{await api('/admin/refunds/'+id+'/status',{method:'PATCH',body:JSON.stringify({status,...(providerRefundId?{providerRefundId}:{})})});await loadFinance()}catch(e){alert(e.message)}
};
window.updateDepositStatus=async(id,status)=>{
 const note=['returned','retained'].includes(status)?prompt(status==='returned'?'Комментарий о возврате залога:':'Причина удержания залога:'):undefined;
 if(['returned','retained'].includes(status)&&(!note||note.trim().length<3))return alert('Добавьте комментарий не короче 3 символов');
 if(!confirm(({held:'Подтвердить фактическое получение залога?',returned:'Подтвердить фактический возврат залога?',retained:'Подтвердить удержание залога?'}[status])))return;
 try{await api('/admin/deposits/'+id+'/status',{method:'PATCH',body:JSON.stringify({status,...(note?{note:note.trim()}:{})})});await loadFinance()}catch(e){alert(e.message)}
};
window.setPenaltyStatus=async(id,status)=>{
 try{await api('/admin/penalties/'+id+'/status',{method:'PATCH',body:JSON.stringify({status})});await loadFinance()}catch(e){alert(e.message);await loadFinance()}
};
$('financePenaltyForm').addEventListener('submit',async e=>{
 e.preventDefault();$('financePenaltyMessage').textContent='';
 const id=$('financePenaltyBooking').value,payload={reason:$('financePenaltyReason').value.trim(),amount:Number($('financePenaltyAmount').value)};
 try{await api('/admin/bookings/'+id+'/penalties',{method:'POST',body:JSON.stringify(payload)});$('financePenaltyForm').reset();$('financePenaltyMessage').textContent='Начисление добавлено';await loadFinance()}catch(err){$('financePenaltyMessage').textContent=err.message}
});
$('depositForm').addEventListener('submit',async e=>{
 e.preventDefault();$('depositMessage').textContent='';
 try{await api('/admin/bookings/'+$('depositBooking').value+'/deposit',{method:'POST',body:JSON.stringify({amount:Number($('depositAmount').value),note:$('depositNote').value.trim()})});$('depositForm').reset();$('depositMessage').textContent='Залог добавлен со статусом «Ожидает внесения»';await loadFinance()}catch(err){$('depositMessage').textContent=err.message}
});
$('financeExpenseForm').addEventListener('submit',async e=>{
 e.preventDefault();$('financeExpenseMessage').textContent='';
 const payload={carId:Number($('financeExpenseCar').value),category:$('financeExpenseCategory').value,expenseDate:$('financeExpenseDate').value,amount:Number($('financeExpenseAmount').value),description:$('financeExpenseDescription').value.trim()};
 try{await api('/admin/expenses',{method:'POST',body:JSON.stringify(payload)});$('financeExpenseForm').reset();$('financeExpenseDate').value=new Date().toISOString().slice(0,10);$('financeExpenseMessage').textContent='Расход добавлен';await loadFinance()}catch(err){$('financeExpenseMessage').textContent=err.message}
});

$('financeExportBtn')?.addEventListener('click',()=>{
 const range=financeDateRange(),type=$('financeExportType').value;
 const query=new URLSearchParams(range).toString();
 window.location.href='/api/admin/finance-export/'+encodeURIComponent(type)+'?'+query;
});
$('financeFrom')?.addEventListener('change',loadFinance);$('financeTo')?.addEventListener('change',loadFinance);
boot();
setInterval(()=>{if(me&&!document.hidden)loadStaffAlerts()},60_000);
document.addEventListener('visibilitychange',()=>{if(me&&!document.hidden)loadStaffAlerts()});
