const $=id=>document.getElementById(id);
let currentUser=null,workspace=null;
async function api(url,options={}){const response=await fetch('/api'+url,{...options,headers:{'Content-Type':'application/json','X-TopAvto-Portal':'staff',...(options.headers||{})}});let data={};try{data=await response.json()}catch{}if(!response.ok){const error=new Error(data.error||'Не удалось выполнить запрос');error.code=data.code;error.tenants=data.tenants||[];throw error}return data}
const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const roleName=role=>({owner:'Владелец автопроката',manager:'Управляющий автопроката'}[role]||role||'Сотрудник');
const statusName=status=>({trial:'Пробный период',active:'Активна',suspended:'Приостановлена'}[status]||status||'Неизвестно');
const date=value=>value?new Date(value.replace(' ','T')+'Z').toLocaleDateString('ru-RU'):'—';
function showLogin(message=''){$('loginView').classList.remove('hidden');$('passwordView').classList.add('hidden');$('app').classList.add('hidden');$('loginError').textContent=message}
function showPassword(){$('loginView').classList.add('hidden');$('app').classList.add('hidden');$('passwordView').classList.remove('hidden')}
function showApp(){ $('loginView').classList.add('hidden');$('passwordView').classList.add('hidden');$('app').classList.remove('hidden') }
function render(data,overview){
 const org=data.organization,account=data.account,metrics=data.metrics;
 $('sideOrgName').textContent=org.name;$('welcomeTitle').textContent='Добро пожаловать, '+(account.name||'управляющий');
 $('userName').textContent=account.name||account.email;$('userRole').textContent=roleName(account.role);
 $('avatar').textContent=(account.name||account.email||'U').trim().slice(0,1).toUpperCase();
 $('accountAvatar').textContent=$('avatar').textContent;$('accountName').textContent=account.name||'—';
 $('accountRole').textContent=roleName(account.role);$('accountEmail').textContent=account.email||'Не указан';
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
  if(session.user.mustChangePassword){showPassword();return}
  currentUser=session.user;showApp();
  const [business,overview]=await Promise.all([api('/business/workspace'),api('/admin/overview')]);
  workspace=business;render(business,overview);
 }catch(error){showLogin(error.message)}
}
$('loginForm').addEventListener('submit',async event=>{
 event.preventDefault();$('loginError').textContent='';
 try{
  const result=await api('/auth/login',{method:'POST',body:JSON.stringify({phone:$('login').value,password:$('password').value,remember:$('remember').checked,tenantSlug:$('tenantSlug').value||undefined})});
  if(!['owner','manager'].includes(result.user.tenantRole))throw new Error('У этой учётной записи нет прав владельца или управляющего');
  if(result.user.mustChangePassword){showPassword();return}
  currentUser=result.user;showApp();
  const [business,overview]=await Promise.all([api('/business/workspace'),api('/admin/overview')]);
  workspace=business;render(business,overview);
 }catch(error){if(error.code==='TENANT_SELECTION_REQUIRED'&&error.tenants.length){$('tenantSlug').innerHTML=error.tenants.map(t=>'<option value="'+esc(t.slug)+'">'+esc(t.name)+' · '+esc(roleName(t.tenantRole))+'</option>').join('');$('tenantChoice').classList.remove('hidden');$('loginError').textContent='Выберите автопрокат и нажмите «Войти» ещё раз.'}else showLogin(error.message)}
});
$('passwordForm').addEventListener('submit',async event=>{event.preventDefault();$('passwordError').textContent='';try{await api('/auth/change-password',{method:'POST',body:JSON.stringify({currentPassword:$('currentPassword').value,newPassword:$('newPassword').value})});toastBusiness('Пароль изменён');await boot()}catch(error){$('passwordError').textContent=error.message}});
function toastBusiness(message){const node=document.createElement('div');node.textContent=message;node.className='business-toast';document.body.appendChild(node);setTimeout(()=>node.remove(),3000)}
$('logout').addEventListener('click',async()=>{try{await api('/auth/logout',{method:'POST'})}finally{location.href='/business.html'}});
boot();