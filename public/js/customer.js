const API="/api"; let token="";let user=null,cars=[],activeClass="",selectedCar=null,authMode="login",availabilityRanges=[],availabilityLoaded=false,appliedPromo=null,promoPending=false,availableExtras=[],extrasLoaded=false,customerBookings=[],bookingFilter="all";
const $=s=>document.querySelector(s), money=n=>new Intl.NumberFormat("ru-RU",{style:"currency",currency:"RUB",maximumFractionDigits:0}).format(Number(n||0));
const esc=s=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
async function api(path,options={}){const headers={"Content-Type":"application/json",...(options.headers||{})};let response;try{response=await fetch(API+path,{...options,headers})}catch{throw new Error("Не удалось связаться с сервером. Проверьте подключение.");}const data=await response.json().catch(()=>({}));if(!response.ok){if(response.status===401){logout(false)}throw new Error(data.error||"Ошибка запроса");}return data}
function toast(msg){const el=$("#toast");el.textContent=msg;el.classList.add("show");setTimeout(()=>el.classList.remove("show"),2400)}
function showPage(id){document.querySelectorAll(".page").forEach(p=>p.classList.toggle("active",p.id===id));document.querySelectorAll(".nav button").forEach(b=>b.classList.toggle("active",b.dataset.page===id));if(id==="bookingsPage")loadBookings();if(id==="profilePage")renderProfile()}
function today(){const d=new Date();d.setMinutes(d.getMinutes()-d.getTimezoneOffset());return d.toISOString().slice(0,10)}
function plusDays(date,n){const d=new Date(date+"T00:00:00");d.setDate(d.getDate()+n);return d.toISOString().slice(0,10)}
function daysBetween(a,b){return Math.round((Date.parse(b+"T00:00:00")-Date.parse(a+"T00:00:00"))/86400000)}
function dateFmt(s){return new Date(s+"T00:00:00").toLocaleDateString("ru-RU",{day:"numeric",month:"short",year:"numeric"})}
async function loadCars(){try{const q=new URLSearchParams();if(activeClass)q.set("class",activeClass);if($("#search").value.trim())q.set("search",$("#search").value.trim());const d=await api("/cars?"+q);cars=d.cars;renderCars()}catch(e){$("#cars").innerHTML=`<div class="empty"><strong>Не удалось загрузить автопарк</strong>${esc(e.message)}<br><br><button class="btn" data-action="loadCars" data-action-args="[]">Повторить</button></div>`}}
function renderCars(){$("#count").textContent=cars.length+" авто";$("#cars").innerHTML=cars.length?cars.map(c=>`<article class="car"><div class="photo"><img src="${esc(c.imageUrl)}" alt="${esc(c.name)}" loading="lazy" data-image-fallback="opacity"><span class="tag">${esc(c.class)}</span></div><div class="carbody"><div class="carline"><h3>${esc(c.name)} <span class="muted">${c.year}</span></h3><div class="price">${money(c.pricePerDay)}<small> / сутки</small></div></div><div class="spec"><span>⚙ ${esc(c.transmission)}</span><span>⛽ ${esc(c.fuel)}</span><span>♙ ${c.seats} мест</span></div><button class="btn full" data-car="${c.id}">Выбрать автомобиль</button></div></article>`).join(""):`<div class="empty"><strong>Автомобили не найдены</strong>Измените фильтр или поисковый запрос.</div>`}
function openModal(title,html){$("#modalTitle").textContent=title;$("#modalBody").innerHTML=html;$("#modal").classList.add("open")}
function closeModal(){$("#modal").classList.remove("open");selectedCar=null}
function openAuth(mode="login"){authMode=mode;renderAuth()}
function renderAuth(){const register=authMode==="register";openModal(register?"Регистрация в TopAvto":"Вход в TopAvto",`<div class="switch"><button class="${!register?"active":""}" data-auth="login">Вход</button><button class="${register?"active":""}" data-auth="register">Регистрация</button></div>${register?'<div class="field"><label>Ваше имя</label><input id="authName" autocomplete="name" placeholder="Как к вам обращаться"></div>':''}<div class="field"><label>Номер телефона</label><input id="authPhone" type="tel" inputmode="tel" autocomplete="tel" placeholder="+7 900 000-00-00" maxlength="18"></div><div class="field"><label>Пароль</label><input id="authPassword" type="password" autocomplete="${register?"new-password":"current-password"}" minlength="8" maxlength="100" placeholder="${register?"Не менее 8 символов":"Ваш пароль"}"></div><button class="btn full" id="authSubmit">${register?"Создать аккаунт":"Войти"}</button><p class="hint">Вход по номеру телефона и паролю. SMS-подтверждение не требуется.</p>`);$("#modalBody").querySelectorAll("[data-auth]").forEach(b=>b.onclick=()=>{authMode=b.dataset.auth;renderAuth()});$("#authSubmit").onclick=submitAuth}
async function submitAuth(){const phone=$("#authPhone").value.trim(),password=$("#authPassword").value;const payload={phone,password,remember:true};if(authMode==="register")payload.name=$("#authName").value.trim();try{const d=await api(authMode==="register"?"/auth/register":"/auth/login",{method:"POST",body:JSON.stringify(payload)});user=d.user;closeModal();updateHeader();toast(authMode==="register"?"Аккаунт создан":"Вы вошли в аккаунт");if($("#bookingsPage").classList.contains("active"))loadBookings();renderProfile()}catch(e){toast(e.message)}}
async function restoreSession(){try{const d=await api("/auth/me");user=d.user}catch{user=null}updateHeader()}
function updateHeader(){$("#accountBtn").textContent=user?(user.name.split(" ")[0]+" · Выйти"):"Войти / Регистрация"}
async function logout(show=true){try{await fetch(API+"/auth/logout",{method:"POST",credentials:"same-origin"})}catch{}user=null;updateHeader();if(show)toast("Вы вышли из аккаунта");renderProfile()}
async function renderProfile(){
 if(!user){$("#profileContent").innerHTML=`<h2>Добро пожаловать в TopAvto</h2><p>Войдите или создайте аккаунт, чтобы управлять бронированиями и профилем.</p><button class="btn full" id="profileLogin">Войти / Регистрация</button>`;$("#profileLogin").onclick=()=>openAuth();return}
 $("#profileContent").innerHTML=`<h2>Личные данные</h2><div class="field"><label>Имя</label><input id="profileName" value="${esc(user.name)}" maxlength="80" autocomplete="name"></div><div class="field"><label>Телефон для входа</label><input value="${esc(user.phone||"")}" disabled></div><div class="field"><label>Телефон</label><input id="profilePhone" value="${esc(user.phone||"")}" type="tel" maxlength="30" autocomplete="tel" disabled></div><button class="btn full" id="saveProfile">Сохранить изменения</button><p class="hint">Роль: ${user.role==="admin"?"Администратор":"Клиент"}</p><hr class="customer-style-1"><h2>Безопасность аккаунта</h2><form id="changePasswordForm" class="form-grid"><label>Текущий пароль<input id="currentPassword" type="password" autocomplete="current-password" required minlength="8"></label><label>Новый пароль<input id="newPassword" type="password" autocomplete="new-password" required minlength="12"></label><label>Повторите новый пароль<input id="confirmNewPassword" type="password" autocomplete="new-password" required minlength="12"></label><div><button class="btn primary" type="submit">Изменить пароль</button><p class="hint" id="passwordChangeMessage" aria-live="polite"></p></div></form><hr class="customer-style-1"><h2>Мои документы</h2><p class="hint">Загрузите паспорт и водительское удостоверение один раз. Они будут автоматически прикладываться к новым бронированиям. Вы можете заменить или удалить их в любой момент.</p><div id="profileDocuments"><div class="loading">Загружаем документы…</div></div><hr class="customer-style-1"><div class="customer-style-2"><h2>Уведомления</h2><button class="btn light" id="refreshNotifications">Обновить</button></div><div id="notificationsList"><div class="loading">Загружаем уведомления…</div></div><hr class="customer-style-1"><button class="btn danger full" id="logout">Выйти из аккаунта</button>`;
 $("#saveProfile").onclick=saveProfile;$("#logout").onclick=()=>logout();$("#refreshNotifications").onclick=loadNotifications;await Promise.all([loadNotifications(),loadProfileDocuments()]);
}
async function saveProfile(){
 const name=$("#profileName").value.trim(),phone=$("#profilePhone").value.trim();
 try{const d=await api("/profile",{method:"PATCH",body:JSON.stringify({name,phone})});user=d.user;updateHeader();toast("Профиль обновлён");renderProfile()}catch(e){toast(e.message)}
}
document.addEventListener("submit",async e=>{
 if(e.target.id!=="changePasswordForm")return;
 e.preventDefault();$("#passwordChangeMessage").textContent="";
 const currentPassword=$("#currentPassword").value,newPassword=$("#newPassword").value,confirmPassword=$("#confirmNewPassword").value;
 if(newPassword!==confirmPassword){$("#passwordChangeMessage").textContent="Новые пароли не совпадают";return}
 try{
  const d=await api("/auth/change-password",{method:"POST",body:JSON.stringify({currentPassword,newPassword})});
  $("#changePasswordForm").reset();
  $("#passwordChangeMessage").textContent="Пароль изменён. Все предыдущие сессии завершены.";
 }catch(error){$("#passwordChangeMessage").textContent=error.message}
});
async function loadProfileDocuments(){
 const box=$("#profileDocuments");if(!box||!user)return;
 box.innerHTML='<div class="loading">Загружаем документы…</div>';
 try{
  const d=await api("/profile/documents"),docs=Object.fromEntries((d.documents||[]).map(x=>[x.documentType,x]));
  const kinds=[["passport","Паспорт"],["driver_license","Водительское удостоверение"]];
  box.innerHTML=kinds.map(([type,label])=>{
   const doc=docs[type],available=!!doc?.available;
   const state=doc?(available?"Сохранён в профиле":"Файл недоступен — загрузите повторно"):"Ещё не загружен";
   return `<article class="customer-style-7"><div class="customer-style-8"><strong>${label}</strong><span class="hint">${state}</span></div>${doc?'<p class="hint">'+esc(doc.originalName)+' · '+(available?'добавлен '+new Date(doc.createdAt+"Z").toLocaleDateString("ru-RU"):"")+'</p>':''}<div class="customer-style-9"><label class="btn customer-style-10">${doc?"Заменить":"Загрузить"}<input type="file" hidden accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" data-profile-upload="${type}"></label>${doc?'<button class="btn danger" data-profile-delete="'+type+'">Удалить</button>':''}</div></article>`;
  }).join("");
  box.querySelectorAll("[data-profile-upload]").forEach(el=>el.onchange=()=>uploadProfileDocument(el));
  box.querySelectorAll("[data-profile-delete]").forEach(el=>el.onclick=()=>deleteProfileDocument(el.dataset.profileDelete));
 }catch(e){box.innerHTML='<p class="hint">'+esc(e.message)+'</p><button class="btn light" id="retryProfileDocuments">Повторить</button>';$("#retryProfileDocuments").onclick=loadProfileDocuments}
}
async function uploadProfileDocument(input){
 const file=input.files?.[0];if(!file)return;
 if(file.size>8*1024*1024){toast("Максимальный размер файла — 8 МБ");input.value="";return}
 const fd=new FormData();fd.append("document",file);fd.append("documentType",input.dataset.profileUpload);
 try{
  const r=await fetch(API+"/profile/documents",{method:"POST",body:fd}),d=await r.json();
  if(!r.ok)throw new Error(d.error||"Не удалось сохранить документ");
  toast("Документ сохранён в профиле");await Promise.all([loadProfileDocuments(),loadNotifications()]);
 }catch(e){toast(e.message)}input.value="";
}
async function deleteProfileDocument(type){
 if(!confirm("Удалить сохранённый документ из профиля? Уже созданные бронирования останутся без изменений."))return;
 try{await api("/profile/documents/"+encodeURIComponent(type),{method:"DELETE"});toast("Документ удалён из профиля");await loadProfileDocuments()}catch(e){toast(e.message)}
}
async function loadNotifications(){
 const box=$("#notificationsList");if(!box||!user)return;
 box.innerHTML='<div class="loading">Загружаем уведомления…</div>';
 try{const d=await api("/notifications");const items=d.notifications||[];box.innerHTML=items.length?items.map(n=>`<article class="customer-notice ${n.readAt?"is-read":"is-unread"}"><div class="customer-style-11"><strong>${esc(n.title)}</strong>${n.readAt?'<span class="muted">Прочитано</span>':`<button class="btn light" data-read-notice="${n.id}">Прочитано</button>`}</div><p class="customer-style-12">${esc(n.body)}</p><span class="hint">${esc(new Date(n.createdAt+"Z").toLocaleString("ru-RU"))}</span></article>`).join(""):'<div class="empty"><strong>Пока нет уведомлений</strong>Здесь появятся сообщения о бронированиях и оплате.</div>';
 box.querySelectorAll("[data-read-notice]").forEach(b=>b.onclick=async()=>{try{await api("/notifications/"+b.dataset.readNotice+"/read",{method:"PATCH",body:"{}"});loadNotifications()}catch(e){toast(e.message)}});
 }catch(e){box.innerHTML=`<p class="hint">${esc(e.message)}</p><button class="btn light" id="retryNotifications">Повторить</button>`;$("#retryNotifications").onclick=loadNotifications}
}
function openBooking(id){if(!user){toast("Сначала войдите в аккаунт");openAuth();return}selectedCar=cars.find(c=>c.id===id);if(!selectedCar)return;appliedPromo=null;promoPending=false;availabilityLoaded=false;extrasLoaded=false;const c=selectedCar;openModal(c.name,`<div class="photo customer-style-13"><img src="${esc(c.imageUrl)}" alt="${esc(c.name)}"></div><div class="spec"><span>${esc(c.class)}</span><span>${esc(c.transmission)}</span><span>${esc(c.fuel)}</span></div><div class="two"><div class="field"><label>Начало аренды</label><input type="date" id="startDate" min="${today()}" value="${today()}"></div><div class="field"><label>Конец аренды</label><input type="date" id="endDate" min="${plusDays(today(),1)}" value="${plusDays(today(),2)}"></div></div><div class="field"><label>Имя</label><input id="customerName" value="${esc(user.name)}" maxlength="80"></div><div class="field"><label>Телефон</label><input id="customerPhone" value="${esc(user.phone||"")}" type="tel" placeholder="+7 900 000-00-00" maxlength="30"></div><div class="field"><label>Промокод</label><div class="customer-style-14"><input id="promoCode" maxlength="32" placeholder="Введите код"><button class="btn" type="button" id="applyPromo">Применить</button></div><p class="hint" id="promoMessage" aria-live="polite"></p></div><div class="field"><label>Дополнительные услуги</label><div id="bookingExtras" class="hint">Загружаем доступные услуги…</div></div><div id="availabilityInfo" class="hint customer-style-15">Проверяем доступность автомобиля…</div><div class="total"><span id="totalLabel">2 суток аренды</span><strong id="totalPrice">${money(c.pricePerDay*2)}</strong></div><button class="btn full" id="sendBooking">Подтвердить заявку</button><p class="hint">Стоимость окончательно проверяется сервером. Подтверждение заявки не означает оплату.</p>`);$("#startDate").onchange=()=>{const min=plusDays($("#startDate").value,1);$("#endDate").min=min;if($("#endDate").value<min)$("#endDate").value=min;updateTotal()};$("#endDate").onchange=updateTotal;$("#sendBooking").onclick=sendBooking;$("#applyPromo").onclick=applyPromo;$("#promoCode").oninput=()=>{if(appliedPromo){appliedPromo=null;$("#promoMessage").textContent="Код изменён — примените скидку заново";updateTotal()}};availabilityRanges=[];loadAvailability(c.id);loadBookingExtras(c.id);updateTotal()}
async function loadAvailability(carId){
 const box=$("#availabilityInfo");if(!box)return;
 box.textContent="Проверяем занятые даты…";
 try{
  const from=today(),to=plusDays(from,90),q=new URLSearchParams({from,to});
  const data=await api(`/cars/${carId}/availability?${q}`);
  availabilityRanges=data.busy||[];availabilityLoaded=true;
  box.textContent=availabilityRanges.length
   ?"Занятые периоды на ближайшие 90 дней: "+availabilityRanges.map(x=>(x.source==="maintenance"?"ТО: ":x.source==="overdue_return"?"Ожидается возврат по бронированию №"+x.bookingId+": ":"Бронь: ")+dateFmt(x.startDate)+" — "+dateFmt(x.endDate)).join("; ")+"."
   :"На ближайшие 90 дней подтверждённых броней нет — автомобиль свободен.";
  updateTotal();
 }catch(error){availabilityRanges=[];availabilityLoaded=true;box.textContent="Не удалось загрузить календарь. Доступность будет дополнительно проверена при отправке заявки.";updateTotal()}
}
async function loadBookingExtras(){
 const box=$("#bookingExtras");if(!box)return;
 extrasLoaded=false;updateTotal();
 box.textContent="Загружаем доступные услуги…";
 try{
  const d=await api("/extras");availableExtras=d.extras||[];
  box.innerHTML=availableExtras.length?availableExtras.map(x=>`<label class="customer-style-16"><input class="extra-option customer-style-17" type="checkbox" data-extra-id="${x.id}" data-price-type="${x.priceType}" data-price="${x.price}"><span><b>${esc(x.name)}</b><br><small>${esc(x.description||"")} · ${money(x.price)} ${x.priceType==="daily"?"за сутки":"разово"}</small></span></label>`).join(""):'<span>Дополнительные услуги пока не настроены.</span>';
  box.querySelectorAll(".extra-option").forEach(input=>input.onchange=updateTotal);
  extrasLoaded=true;updateTotal();
 }catch(e){availableExtras=[];extrasLoaded=true;box.textContent="Не удалось загрузить услуги: "+e.message;updateTotal()}
}
async function applyPromo(){
 const code=$("#promoCode").value.trim();
 if(!code){$("#promoMessage").textContent="Введите промокод";return}
 const payload={code,carId:selectedCar.id,startDate:$("#startDate").value,endDate:$("#endDate").value};
 promoPending=true;updateTotal();
 try{
  const d=await api("/promos/validate",{method:"POST",body:JSON.stringify(payload)});
  appliedPromo={code:d.code,carId:selectedCar.id,startDate:payload.startDate,endDate:payload.endDate,discountAmount:d.discountAmount};
  $("#promoMessage").textContent="Скидка "+money(d.discountAmount)+" применена";
 }catch(e){appliedPromo=null;$("#promoMessage").textContent=e.message}
 finally{promoPending=false;updateTotal()}
}
function updateTotal(){
 // Async availability/extras responses and the submit finally-block may finish after the modal closes.
 // Ignore stale updates once the selected car and booking controls are gone.
 if(!selectedCar||!$("#startDate")||!$("#endDate")||!$("#totalLabel")||!$("#totalPrice")||!$("#sendBooking"))return;
 const start=$("#startDate").value,end=$("#endDate").value,n=daysBetween(start,end);
 const conflict=n>0&&availabilityRanges.some(x=>x.startDate<end&&x.endDate>start);
 if(appliedPromo&&(appliedPromo.carId!==selectedCar.id||appliedPromo.startDate!==start||appliedPromo.endDate!==end)){
  appliedPromo=null;const message=$("#promoMessage");if(message)message.textContent="Период изменён — примените промокод заново";
 }
 const baseRate=selectedCar.pricePerDay,rate=n>=14?(selectedCar.price14Plus||selectedCar.price7To13||baseRate):n>=7?(selectedCar.price7To13||baseRate):baseRate;
 const subtotal=Math.max(0,n)*rate,longRentalDiscount=Math.max(0,n)*(baseRate-rate),discount=appliedPromo?appliedPromo.discountAmount:0;
 const extrasTotal=[...document.querySelectorAll("#bookingExtras .extra-option:checked")].reduce((sum,input)=>sum+Number(input.dataset.price)*(input.dataset.priceType==="daily"?Math.max(0,n):1),0);
 $("#totalLabel").textContent=n>0?(conflict?"Выбранный период занят":`${n} суток аренды`+(longRentalDiscount?" · длительная аренда −"+money(longRentalDiscount):"")+(discount?" · промокод −"+money(discount):"")+(extrasTotal?" · услуги "+money(extrasTotal):"")):"Выберите корректные даты";
 $("#totalPrice").textContent=money(Math.max(0,subtotal-discount+extrasTotal));
 $("#sendBooking").disabled=n<1||conflict||!availabilityLoaded||promoPending||!extrasLoaded;
}
let bookingSubmitting=false;async function sendBooking(){if(bookingSubmitting)return;const button=$("#sendBooking");if(!button||button.disabled)return;bookingSubmitting=true;button.disabled=true;const originalLabel=button.textContent;button.textContent="Отправляем заявку…";const body={carId:selectedCar.id,startDate:$("#startDate").value,endDate:$("#endDate").value,customerName:$("#customerName").value.trim(),customerPhone:$("#customerPhone").value.trim(),promoCode:appliedPromo?.code||"",extras:[...document.querySelectorAll("#bookingExtras .extra-option:checked")].map(input=>({serviceId:Number(input.dataset.extraId),quantity:1}))};try{const d=await api("/bookings",{method:"POST",body:JSON.stringify(body)});closeModal();const totalDiscount=(d.booking.discountAmount||0)+(d.booking.longRentalDiscount||0);toast(totalDiscount?"Бронирование сохранено со скидкой "+money(totalDiscount):"Бронирование сохранено на сервере");showPage("bookingsPage")}catch(e){toast(e.message)}finally{bookingSubmitting=false;if(button.isConnected){button.disabled=false;button.textContent=originalLabel;updateTotal()}}}
function isCurrentRental(b){const today=new Date().toISOString().slice(0,10);return b.status==="confirmed"&&b.reviewStatus==="approved"&&b.startDate<=today&&b.endDate>today;}
function bookingCategory(b){
 if(b.status==="cancelled")return "cancelled";
 if(b.status==="completed")return "completed";
 if(b.reviewStatus==="pending"||b.reviewStatus==="rejected"||b.status==="pending")return "pending";
 return "active";
}
function bookingStatusLabel(b){
 const category=bookingCategory(b);
 return b.reviewStatus==="rejected"?"Нужно исправить документы":({pending:"На проверке",active:"Подтверждено",completed:"Завершено",cancelled:"Отменено"})[category];
}
function bookingProgress(b){
 const category=bookingCategory(b);
 const steps=["Заявка", "Проверка", "Подтверждение", "Аренда"];
 const current=category==="pending"?1:category==="active"?3:4;
 if(category==="cancelled")return '<p class="booking-progress-note">Заявка отменена</p>';
 return '<div class="booking-progress" aria-label="Этап бронирования">'+steps.map((label,i)=>'<span class="'+(i<current?"done":"")+'"><i></i><small>'+label+'</small></span>').join("")+'</div>';
}
function historyDate(value){
 const raw=String(value||"");
 const date=new Date(raw.includes("T")?raw:raw.replace(" ","T")+"Z");
 return Number.isNaN(date.getTime())?esc(raw):date.toLocaleString("ru-RU",{day:"2-digit",month:"short",year:"numeric",hour:"2-digit",minute:"2-digit"});
}
function historyStatusLabel(status){
 return ({pending_review:"Заявка отправлена",pending:"Ожидает проверки",confirmed:"Бронирование подтверждено",rejected:"Заявка отклонена",cancelled:"Заявка отменена",completed:"Аренда завершена"})[status]||"Статус обновлён";
}
function renderBookings(){
 const box=$("#bookings");
 const counts={all:customerBookings.length,pending:0,active:0,completed:0,cancelled:0};
 customerBookings.forEach(b=>counts[bookingCategory(b)]++);
 const summary=$("#bookingSummary");
 if(summary)summary.innerHTML='<div class="booking-stat"><b>'+counts.all+'</b><span>Всего</span></div><div class="booking-stat"><b>'+counts.pending+'</b><span>На проверке</span></div><div class="booking-stat"><b>'+counts.active+'</b><span>Активные</span></div><div class="booking-stat"><b>'+counts.completed+'</b><span>Завершено</span></div>';
 document.querySelectorAll("[data-booking-filter]").forEach(button=>{
  const key=button.dataset.bookingFilter;
  button.classList.toggle("active",key===bookingFilter);
  button.querySelector("em")?.replaceChildren(document.createTextNode(String(counts[key]??0)));
 });
 const rows=customerBookings.filter(b=>bookingFilter==="all"||bookingCategory(b)===bookingFilter);
 if(!rows.length){
  box.innerHTML='<div class="empty"><strong>'+(customerBookings.length?"В этой категории пока пусто":"Пока нет бронирований")+'</strong>'+(customerBookings.length?"Выберите другой фильтр, чтобы увидеть остальные поездки.":"Выберите автомобиль в автопарке, чтобы оформить первую заявку.")+'</div>';
  return;
 }
 box.innerHTML=rows.map(b=>{
  const category=bookingCategory(b),status=bookingStatusLabel(b),currentRental=isCurrentRental(b);
  const details=[b.extrasTotal?"Дополнительные услуги: "+money(b.extrasTotal):"",b.extras?.length?b.extras.map(x=>esc(x.name)).join(", "):"",b.promoCode?"Промокод "+esc(b.promoCode)+" · скидка "+money(b.discountAmount):"",b.longRentalDiscount?"Цена с учётом длительной аренды · экономия "+money(b.longRentalDiscount):""].filter(Boolean).join(" · ");
  const docsMessage=b.reviewStatus==="pending"?"Администратор проверит паспорт и водительское удостоверение, после проверки подтвердит бронирование.":b.reviewStatus==="rejected"?"Нужно исправить документы по замечанию менеджера.":b.reviewStatus==="approved"?"Документы проверены.":"Статус документов можно уточнить у менеджера.";
  return '<article class="booking customer-booking'+(currentRental?' current-rental':'')+'" data-category="'+category+'"><div class="bookinghead"><div><span class="booking-number">Заявка №'+b.id+'</span><strong>'+esc(b.carName)+'</strong></div><span class="status '+(category==="pending"?"pending":category)+ '">'+(currentRental?"Сейчас в аренде":status)+'</span></div>'+(currentRental?'<div class="current-rental-note">Автомобиль сейчас у вас. При необходимости запросите продление заранее — менеджер проверит возможность.</div>':'')+bookingProgress(b)+'<details class="booking-history" data-booking-history="'+b.id+'"><summary>История заявки</summary><div class="booking-history-items"><p class="hint">Откройте, чтобы посмотреть этапы обработки.</p></div></details>'+(category==="pending"&&b.holdExpiresAt?'<div class="booking-callout">Временный резерв действует до '+new Date(b.holdExpiresAt).toLocaleTimeString("ru-RU",{hour:"2-digit",minute:"2-digit"})+'. На проверку документов отведено 4 часа.</div>':"")+'<div class="booking-facts"><div><small>Начало аренды</small><b>'+dateFmt(b.startDate)+'</b></div><div><small>Возврат</small><b>'+dateFmt(b.endDate)+'</b></div><div><small>Срок</small><b>'+b.days+' суток</b></div><div><small>Стоимость</small><b>'+money(b.totalPrice)+'</b></div></div><p class="hint">До этого оплата недоступна: заявка сначала проходит проверку менеджером.</p>'+(details?'<p class="booking-extra">'+details+'</p>':"")+'<div class="booking-contact">Данные арендатора: '+esc(b.customerName)+' · '+esc(b.customerPhone)+'</div><div class="actions customer-style-18">'+(["completed","cancelled"].includes(b.status)?`<button class="btn" data-repeat-booking="${b.carId}">Повторить бронирование</button>`:"")+'<button class="btn light" data-contract="'+b.id+'">Договор</button>'+(b.contractSignedAt?'<span class="hint">Согласие зафиксировано: '+esc(b.contractSignerName||"")+'</span>':b.status==="confirmed"&&b.reviewStatus==="approved"?'<button class="btn light" data-sign="'+b.id+'">Подтвердить договор</button>':"")+(b.status==="confirmed"&&b.reviewStatus==="approved"?'<button class="btn" data-extension="'+b.id+'">Запросить продление</button><button class="btn danger" data-cancel="'+b.id+'">Отменить</button>':"")+'</div><div class="hint" data-extension-status="'+b.id+'"></div><div class="booking-docs"><strong>Документы и проверка</strong><p class="hint">'+docsMessage+'</p><div class="customer-style-20"><label class="btn light customer-style-10">Паспорт<input type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" data-upload="'+b.id+'" data-type="passport" hidden></label><label class="btn light customer-style-10">Водительское удостоверение<input type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" data-upload="'+b.id+'" data-type="driver_license" hidden></label></div><div class="hint" data-docstatus="'+b.id+'">Загрузка статуса…</div></div></article>';
 }).join("");
 box.querySelectorAll('[data-upload]').forEach(el=>el.onchange=()=>uploadBookingDocument(el));
 box.querySelectorAll('[data-contract]').forEach(el=>el.onclick=()=>openContract(el.dataset.contract));
 box.querySelectorAll('[data-repeat-booking]').forEach(el=>el.onclick=()=>{const carId=Number(el.dataset.repeatBooking);if(!cars.some(car=>car.id===carId)){toast("Этот автомобиль больше недоступен. Выберите другой автомобиль в автопарке.");return}openBooking(carId)});
 box.querySelectorAll('[data-sign]').forEach(el=>el.onclick=()=>signContract(el.dataset.sign));
 box.querySelectorAll('[data-extension]').forEach(el=>el.onclick=()=>requestBookingExtension(el.dataset.extension));
 box.querySelectorAll('[data-extension-status]').forEach(async el=>{try{const d=await api('/bookings/'+el.dataset.extensionStatus+'/extensions');const r=d.requests?.[0];if(r){const label={requested:"Запрос на продление ожидает решения менеджера",approved:"Продление одобрено до "+dateFmt(r.requestedEndDate),rejected:"Запрос на продление отклонён"+(r.reviewNote?": "+r.reviewNote:"")};el.textContent=label[r.status]||""}}catch{el.textContent=""}});
 box.querySelectorAll('[data-cancel]').forEach(el=>el.onclick=()=>cancelBooking(el.dataset.cancel));
 box.querySelectorAll('[data-docstatus]').forEach(async el=>{try{const d=await api('/bookings/'+el.dataset.docstatus+'/documents');el.textContent=d.documents.length?d.documents.map(x=>(x.documentType==='passport'?'Паспорт':'Права')+': '+({pending:'на проверке',approved:'одобрен',rejected:'нужна повторная загрузка'}[x.status])).join(' · '):'Документы ещё не загружены'}catch{el.textContent='Не удалось загрузить статус документов'}});
 box.querySelectorAll('[data-booking-history]').forEach(el=>{
  let loaded=false;
  el.addEventListener("toggle",async()=>{
   if(!el.open||loaded)return;
   const list=el.querySelector(".booking-history-items");
   loaded=true;list.innerHTML='<p class="hint">Загружаем историю…</p>';
   try{
    const d=await api("/bookings/"+encodeURIComponent(el.dataset.bookingHistory)+"/history");
    const items=d.history||[];
    list.innerHTML=items.length?'<ol class="booking-history-list">'+items.map(item=>{
     const actor=item.actorRole==="admin"?"Менеджер":item.actorRole==="customer"?"Клиент":"Система";
     return '<li><span class="booking-history-dot"></span><div><strong>'+esc(historyStatusLabel(item.toStatus))+'</strong><p>'+esc(item.reason||"Изменение статуса заявки")+'</p><small>'+historyDate(item.createdAt)+' · '+actor+'</small></div></li>';
    }).join("")+'</ol>':'<p class="hint">История изменений пока пуста.</p>';
   }catch(error){loaded=false;list.innerHTML='<p class="hint">'+esc(error.message||"Не удалось загрузить историю")+'. Закройте и откройте раздел, чтобы повторить.</p>'}
  });
 });

}
async function loadBookings(){
 if(!user){$("#bookings").innerHTML='<div class="empty"><strong>Войдите, чтобы увидеть брони</strong>Ваши заявки будут доступны после авторизации.<br><br><button class="btn" id="bookLogin">Войти</button></div>';if($("#bookLogin"))$("#bookLogin").onclick=()=>openAuth();if($("#bookingSummary"))$("#bookingSummary").innerHTML="";return}
 $("#bookings").innerHTML='<div class="loading">Загружаем ваши поездки…</div>';
 try{const d=await api("/bookings");customerBookings=d.bookings||[];renderBookings()}
 catch(e){$("#bookings").innerHTML='<div class="empty">'+esc(e.message)+'<br><br><button class="btn" id="retryBookings">Повторить</button></div>';$("#retryBookings").onclick=loadBookings}
}
async function openContract(id){
 const tab=window.open("about:blank","_blank");
 if(!tab){toast("Разрешите открытие новой вкладки для просмотра договора");return}
 tab.document.write("<p class='customer-style-21'>Загружаем договор…</p>");
 try{
  const response=await fetch(API+`/bookings/${encodeURIComponent(id)}/contract`,{});
  const body=await response.text();
  if(!response.ok){
   let message="Не удалось открыть договор";
   try{message=JSON.parse(body).error||message}catch{}
   throw new Error(message);
  }
  if(!(response.headers.get("content-type")||"").includes("text/html"))throw new Error("Сервер вернул документ в неожиданном формате");
  const url=URL.createObjectURL(new Blob([body],{type:"text/html;charset=utf-8"}));
  tab.location.replace(url);
  setTimeout(()=>URL.revokeObjectURL(url),60000);
 }catch(error){tab.close();toast(error.message||"Не удалось открыть договор")}
}
async function signContract(id){const name=prompt("Введите ФИО арендатора для подтверждения согласия с предварительным договором:",user?.name||"");if(!name)return;if(!confirm("Подтверждаете согласие с условиями предварительного договора? Это действие будет записано в журнале приложения."))return;try{const d=await api(`/bookings/${id}/signature`,{method:"POST",body:JSON.stringify({signerName:name,accepted:true})});toast(d.notice||"Подтверждение сохранено")}catch(e){toast(e.message)}}
async function uploadBookingDocument(input){const file=input.files?.[0];if(!file)return;if(file.size>8*1024*1024){toast('Максимальный размер файла — 8 МБ');input.value='';return}const fd=new FormData();fd.append('document',file);fd.append('documentType',input.dataset.type);try{const r=await fetch(API+`/bookings/${input.dataset.upload}/documents`,{method:'POST',body:fd}),d=await r.json();if(!r.ok)throw new Error(d.error||'Ошибка загрузки');toast('Документ отправлен на проверку');loadBookings()}catch(e){toast(e.message)}input.value=''}
async function startPayment(id){try{const d=await api(`/bookings/${id}/checkout`,{method:'POST',body:'{}'});location.href=d.checkoutUrl}catch(e){toast(e.message)}}

function statusText(s){return({confirmed:"Подтверждено",cancelled:"Отменено",completed:"Завершено"})[s]||s}
async function cancelBooking(id){if(!confirm("Отменить эту заявку?"))return;try{await api(`/bookings/${id}/cancel`,{method:"PATCH",body:"{}"});toast("Заявка отменена");loadBookings()}catch(e){toast(e.message)}}
async function requestBookingExtension(id){
 const value=prompt("Введите новую дату возврата в формате ГГГГ-ММ-ДД (например, 2026-12-05):");
 if(!value)return;
 const endDate=value.trim();
 if(!/^\d{4}-\d{2}-\d{2}$/.test(endDate)){toast("Используйте формат ГГГГ-ММ-ДД");return}
 try{const d=await api(`/bookings/${id}/extensions`,{method:"POST",body:JSON.stringify({endDate})});toast("Запрос отправлен. Доплата по расчёту: "+money(d.additionalAmount)+". Ожидайте решения менеджера.");loadBookings()}
 catch(e){toast(e.message)}
}
async function requestBookingCancellation(id){const reason=prompt('Укажите причину отмены бронирования:');if(!reason)return;try{await api(`/bookings/${id}/cancellation-request`,{method:'POST',body:JSON.stringify({reason:reason.trim()})});toast('Запрос отправлен менеджеру TopAvto');loadBookings()}catch(e){toast(e.message)}}
$("#filters").onclick=e=>{const b=e.target.closest("[data-class]");if(!b)return;activeClass=b.dataset.class;document.querySelectorAll(".chip").forEach(x=>x.classList.toggle("active",x===b));loadCars()};
let searchTimer;$("#search").oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(loadCars,220)};
$("#cars").onclick=e=>{const b=e.target.closest("[data-car]");if(b)openBooking(Number(b.dataset.car))};
$("#bookings").onclick=e=>{const b=e.target.closest("[data-cancel]");if(b)cancelBooking(Number(b.dataset.cancel))};
document.querySelector("#bookingFilters")?.addEventListener("click",e=>{const b=e.target.closest("[data-booking-filter]");if(!b)return;bookingFilter=b.dataset.bookingFilter;renderBookings()});
document.querySelectorAll(".nav button").forEach(b=>b.onclick=()=>showPage(b.dataset.page));
$("#accountBtn").onclick=()=>user?logout():openAuth();
$("#closeModal").onclick=closeModal;$("#modal").onclick=e=>{if(e.target===$("#modal"))closeModal()};document.onkeydown=e=>{if(e.key==="Escape")closeModal()};
(async()=>{await restoreSession();await loadCars();const paymentResult=new URLSearchParams(location.search).get("payment");if(paymentResult){history.replaceState({}, "", location.pathname);if(paymentResult==="success"){showPage("bookingsPage");toast("Возврат после оплаты. Проверяем статус в Т-Банке…")}else toast("Платёж не завершён. Можно попробовать ещё раз.")}if("serviceWorker"in navigator&&location.protocol!=="file:")navigator.serviceWorker.register("./sw.js").catch(()=>{});})();
