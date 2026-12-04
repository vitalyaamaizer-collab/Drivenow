const $=id=>document.getElementById(id);
let currentUser=null,workspace=null;
async function api(url,options={}){const response=await fetch('/api'+url,{...options,headers:{'Content-Type':'application/json','X-TopAvto-Portal':'staff',...(options.headers||{})}});let data={};try{data=await response.json()}catch{}if(!response.ok)throw new Error(data.error||'Не удалось выполнить запрос');return data}
const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const roleName=role=>({owner:'Владелец автопроката',manager:'Управляющий автопроката'}[role]||role||'Сотрудник');
const statusName=status=>({trial:'Пробный период',active:'Активна',suspended:'Приостановлена'}[status]||status||'Неизвестно');
const date=value=>value?new Date(value.replace(' ','T')+'Z').toLocaleDateString('ru-RU'):'—';
function showLogin(message=''){$('loginView').classList.remove('hidden');$('app').classList.add('hidden');$('loginError').textContent=message}
function showApp(){ $('loginView').classList.add('hidden');$('app').classList.remove('hidden') }
function showForcedPasswordChange(){
 const root=$('loginView');
 root.classList.remove('hidden');
 $('app').classList.add('hidden');
 root.innerHTML=`<form id="forcedPasswordForm" class="login-card">
  <div class="brand-mark">TOP<span>AVTO</span></div>
  <div class="eyebrow">БЕЗОПАСНОСТЬ АККАУНТА</div>
  <h1>Смените временный пароль</h1>
  <p class="muted">Для продолжения работы задайте постоянный пароль длиной не менее 12 символов.</p>
  <label for="forcedCurrentPassword">Временный пароль</label><input id="forcedCurrentPassword" type="password" autocomplete="current-password" minlength="8" required>
  <label for="forcedNewPassword">Новый пароль</label><input id="forcedNewPassword" type="password" autocomplete="new-password" minlength="12" maxlength="100" required>
  <label for="forcedConfirmPassword">Повторите новый пароль</label><input id="forcedConfirmPassword" type="password" autocomplete="new-password" minlength="12" maxlength="100" required>
  <p id="forcedPasswordError" class="error" role="alert"></p>
  <button id="forcedPasswordSubmit" class="btn primary" type="submit">Сохранить пароль</button>
 </form>`;
 $('forcedPasswordForm').addEventListener('submit',async event=>{
  event.preventDefault();
  const currentPassword=$('forcedCurrentPassword').value;
  const newPassword=$('forcedNewPassword').value;
  if(newPassword!==$('forcedConfirmPassword').value){$('forcedPasswordError').textContent='Новые пароли не совпадают';return}
  if(currentPassword===newPassword){$('forcedPasswordError').textContent='Новый пароль должен отличаться от временного';return}
  $('forcedPasswordSubmit').disabled=true;$('forcedPasswordError').textContent='';
  try{
   await api('/auth/change-password',{method:'POST',body:JSON.stringify({currentPassword,newPassword})});
   await boot();
  }catch(error){$('forcedPasswordError').textContent=error.message;$('forcedPasswordSubmit').disabled=false}
 });
}
function render(data,overview){
 const org=data.organization,account=data.account,metrics=data.metrics;
 $('sideOrgName').textContent=org.name;$('welcomeTitle').textContent='Добро пожаловать, '+(account.name||'управляющий');
 $('userName').textContent=account.name||account.email;$('userRole').textContent=roleName(account.role);
 $('avatar').textContent=(account.name||account.email||'U').trim().slice(0,1).toUpperCase();
 $('accountAvatar').textContent=$('avatar').textContent;$('accountName').textContent=account.name||'—';
 $('accountRole').textContent=roleName(account.role);$('accountEmail').textContent=account.email&&!account.email.endsWith('@phone.topavto.local')?account.email:'Не указан';
 $('accountPhone').textContent=account.phone||'Не указан';$('accountPermissions').textContent='Доступ к управлению своей организацией';
 $('carsCount').textContent=metrics.cars.active;$('carsNote').textContent='активных из '+metrics.cars.total;
 $('bookingsCount').textContent=metrics.bookings.total;$('bookingsNote').textContent=metrics.bookings.confirmed+' подтверждено';
 $('pendingCount').textContent=metrics.bookings.pending;$('teamCount').textContent=metrics.team;
 $('tenantName').textContent=org.name;$('tenantSlug').textContent=org.slug;
 $('tenantPlan').textContent=org.planCode||'Базовый';$('tenantCreated').textContent=date(org.createdAt);
 $('tenantStatus').textContent=statusName(org.status);$('tenantStatus').className='pill '+(org.status||'');
 $('tenantFoot').textContent='· '+org.slug;
 const domains=data.domains||[];
 $('domainList').innerHTML=domains.length?domains.map(d=>'<div><b>'+esc(d.hostname)+'</b> · '+esc(d.status==='active'?'Подключён':d.status==='pending'?'Ожидает проверки':'Отключён')+'</div>').join(''):'Пользовательский домен пока не подключён';
 if(overview?.bookings){$('bookingsCount').textContent=overview.bookings.total??metrics.bookings.total;$('pendingCount').textContent=metrics.bookings.pending}
}
async function boot(){
 try{
  const session=await api('/auth/me');
  if(!['owner','manager'].includes(session.user.tenantRole))throw new Error('Для входа нужен аккаунт владельца или управляющего автопроката');
  if(session.user.mustChangePassword){showForcedPasswordChange();return}
  currentUser=session.user;showApp();
  const [business,overview]=await Promise.all([api('/business/workspace'),api('/admin/overview')]);
  workspace=business;render(business,overview);
 }catch(error){showLogin(error.message)}
}
$('loginForm').addEventListener('submit',async event=>{
 event.preventDefault();$('loginError').textContent='';
 try{
  const result=await api('/auth/login',{method:'POST',body:JSON.stringify({phone:$('login').value,password:$('password').value,remember:$('remember').checked})});
  if(!['owner','manager'].includes(result.user.tenantRole))throw new Error('У этой учётной записи нет прав владельца или управляющего');
  if(result.user.mustChangePassword){showForcedPasswordChange();return}
  currentUser=result.user;showApp();
  const [business,overview]=await Promise.all([api('/business/workspace'),api('/admin/overview')]);
  workspace=business;render(business,overview);
 }catch(error){showLogin(error.message)}
});
$('logout').addEventListener('click',async()=>{try{await api('/auth/logout',{method:'POST'})}finally{location.href='/business.html'}});
boot();