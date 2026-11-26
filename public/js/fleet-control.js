const $=id=>document.getElementById(id);
const esc=value=>String(value??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const money=value=>new Intl.NumberFormat("ru-RU",{style:"currency",currency:"RUB",maximumFractionDigits:0}).format(Number(value||0));
const date=value=>value?new Date(value+"T00:00:00").toLocaleDateString("ru-RU"):"—";
let cars=[],records=[],preparations=[];
async function api(url,options={}){const response=await fetch("/api"+url,{...options,headers:{"Content-Type":"application/json","X-TopAvto-Portal":"staff",...(options.headers||{})}});let data={};try{data=await response.json()}catch{}if(!response.ok)throw new Error(data.error||"Ошибка запроса");return data}
function statusLabel(status){return ({planned:"Запланировано",completed:"Завершено",cancelled:"Отменено"})[status]||status}
function render(){
 const planned=records.filter(x=>x.status==="planned"),blocked=planned.filter(x=>x.blocksBooking);
 $("stats").innerHTML=[["Запланировано",planned.length],["Блокируют аренду",blocked.length],["Завершено",records.filter(x=>x.status==="completed").length]].map(([label,value])=>'<article><span>'+label+'</span><strong>'+value+'</strong></article>').join("");
 const status=$("statusFilter").value,block=$("blockFilter").value;
 const filtered=records.filter(x=>(!status||x.status===status)&&(!block||(block==="yes"?x.blocksBooking:!x.blocksBooking)));
 $("maintenanceList").innerHTML=filtered.length?filtered.map(x=>'<article class="record"><div class="record-main"><div class="record-title"><h3>'+esc(x.carName)+' · '+esc(x.type)+'</h3><span class="status '+esc(x.status)+'">'+statusLabel(x.status)+'</span></div><p>'+esc(x.description)+'</p><div class="meta"><span>'+date(x.dueDate)+' — '+date(x.endDate||x.dueDate)+'</span><span>'+money(x.cost)+'</span>'+(x.odometerKm!==null&&x.odometerKm!==undefined?'<span>'+Number(x.odometerKm).toLocaleString("ru-RU")+' км</span>':'')+'</div><div class="flags">'+(x.blocksBooking?'<span class="flag blocked">Автомобиль недоступен для бронирования</span>':'<span class="flag">Без блокировки бронирования</span>')+'</div></div><div class="record-actions">'+(x.status==="planned"?'<button class="button primary small" data-complete="'+x.id+'">Завершить</button><button class="button danger small" data-cancel="'+x.id+'">Отменить</button>':'')+'</div></article>').join(""):'<div class="empty">Записей с такими параметрами пока нет</div>';
}

function renderPreparation(){
 const item=preparations.find(x=>String(x.carId)===$("prepCarId").value);
 document.querySelectorAll("[data-check]").forEach(input=>{input.checked=!!item?.checklist?.[input.dataset.check]});
 $("prepNotes").value=item?.notes||"";
 $("prepStatus").textContent=item?(item.ready?"Готов к выдаче":"Не все пункты отмечены"):"Не проверено";
 $("prepStatus").className="status "+(item?.ready?"completed":"planned");
 $("prepUpdated").textContent=item?.updatedAt?"Обновлено: "+new Date(item.updatedAt.replace(" ","T")+"Z").toLocaleString("ru-RU")+(item.updatedBy?" · "+item.updatedBy:""):"";
}
$("prepCarId").addEventListener("change",renderPreparation);
$("savePreparation").addEventListener("click",async()=>{
 const carId=Number($("prepCarId").value),message=$("prepMessage");
 if(!carId){message.className="message error";message.textContent="Сначала выберите автомобиль.";return}
 const checklist=Object.fromEntries([...document.querySelectorAll("[data-check]")].map(input=>[input.dataset.check,input.checked]));
 message.className="message";message.textContent="Сохраняем…";
 try{const result=await api("/admin/cars/"+carId+"/preparation",{method:"PUT",body:JSON.stringify({checklist,notes:$("prepNotes").value.trim()})});message.className="message "+(result.ready?"success":"");message.textContent=result.ready?"Автомобиль отмечен как готовый к выдаче.":"Чек-лист сохранён. Остались незаполненные пункты.";await load()}
 catch(error){message.className="message error";message.textContent=error.message}
});
\nasync function loadExtensions(){
 const box=$("extensionRequests");
 if(!box)return;
 box.innerHTML='<div class="empty">Загружаем запросы…</div>';
 try{
  const d=await api("/admin/extension-requests"),status=$("extensionStatus")?.value||"";
  const requests=(d.requests||[]).filter(x=>!status||x.status===status);
  box.innerHTML=requests.length?requests.map(x=>'<article class="record"><div class="record-main"><div class="record-title"><h3>№'+x.bookingId+' · '+esc(x.carName)+'</h3><span class="status '+(x.status==="requested"?"planned":x.status==="approved"?"completed":"cancelled")+'">'+({requested:"Ожидает решения",approved:"Одобрено",rejected:"Отклонено"}[x.status])+'</span></div><p>'+esc(x.customerName)+' · '+esc(x.customerPhone||"")+'</p><div class="meta"><span>Было: '+date(x.baseEndDate)+'</span><span>Запрошено: '+date(x.requestedEndDate)+'</span><span>Доплата: '+money(x.additionalAmount)+'</span></div>'+(x.reviewNote?'<p>Комментарий: '+esc(x.reviewNote)+'</p>':'')+'</div><div class="record-actions">'+(x.status==="requested"?'<button class="button primary small" data-extension-approve="'+x.id+'">Одобрить</button><button class="button danger small" data-extension-reject="'+x.id+'">Отклонить</button>':'')+'</div></article>').join(""):'<div class="empty">Запросов с таким статусом нет</div>';
 }catch(error){box.innerHTML='<div class="empty error">'+esc(error.message)+'</div>'}
}
async function decideExtension(id,status){
 const note=status==="rejected"?(prompt("Укажите причину отказа (необязательно):")||""):"";
 if(!confirm(status==="approved"?"Одобрить продление? Новая дата возврата появится в календаре.":"Отклонить запрос на продление?"))return;
 try{const d=await api("/admin/extension-requests/"+id,{method:"PATCH",body:JSON.stringify({status,note})});alert(status==="approved"?"Продление одобрено. Доплата: "+money(d.additionalAmount):"Запрос отклонён.");await loadExtensions()}
 catch(error){alert(error.message)}
}
$("extensionRequests")?.addEventListener("click",event=>{
 const approve=event.target.closest("[data-extension-approve]"),reject=event.target.closest("[data-extension-reject]"),button=approve||reject;
 if(button)decideExtension(Number(button.dataset.extensionApprove||button.dataset.extensionReject),approve?"approved":"rejected");
});
$("refreshExtensions")?.addEventListener("click",loadExtensions);
$("extensionStatus")?.addEventListener("change",loadExtensions);

async function load(){
 $("maintenanceList").innerHTML='<div class="empty">Загружаем данные…</div>';
 try{const [carData,maintenanceData,prepData]=await Promise.all([api("/admin/cars"),api("/admin/maintenance"),api("/admin/preparation")]);cars=carData.cars||[];records=maintenanceData.maintenance||[];preparations=prepData.items||[];$("carId").innerHTML='<option value="">Выберите автомобиль</option>'+cars.filter(x=>x.active).map(x=>'<option value="'+x.id+'">'+esc(x.name)+'</option>').join("");$("prepCarId").innerHTML='<option value="">Выберите автомобиль</option>'+preparations.map(x=>'<option value="'+x.carId+'">'+esc(x.carName)+'</option>').join("");if(!$("prepCarId").value&&preparations.length)$("prepCarId").value=String(preparations[0].carId);render();renderPreparation();loadExtensions()}
 catch(error){$("maintenanceList").innerHTML='<div class="empty error">'+esc(error.message)+'</div>';if(error.message.toLowerCase().includes("авторизац")||error.message.toLowerCase().includes("войд"))$("formMessage").textContent="Сначала войдите в панель TopAvto."}
}
$("maintenanceForm").addEventListener("submit",async event=>{
 event.preventDefault();const message=$("formMessage");message.className="message";message.textContent="Сохраняем…";
 const payload={carId:Number($("carId").value),type:$("type").value,description:$("description").value.trim(),dueDate:$("dueDate").value,endDate:$("endDate").value,blocksBooking:$("blocksBooking").checked,odometerKm:$("odometerKm").value?Number($("odometerKm").value):null,cost:Number($("cost").value||0)};
 try{await api("/admin/maintenance",{method:"POST",body:JSON.stringify(payload)});$("maintenanceForm").reset();$("blocksBooking").checked=true;$("cost").value="0";message.className="message success";message.textContent="Запись сохранена. Доступность автомобиля обновлена.";await load()}
 catch(error){message.className="message error";message.textContent=error.message}
});
$("maintenanceList").addEventListener("click",async event=>{
 const complete=event.target.closest("[data-complete]"),cancel=event.target.closest("[data-cancel]"),button=complete||cancel;if(!button)return;
 const id=Number(button.dataset.complete||button.dataset.cancel),next=complete?"completed":"cancelled";
 if(!confirm(complete?"Отметить обслуживание как завершённое?":"Отменить запись обслуживания?"))return;
 button.disabled=true;try{await api("/admin/maintenance/"+id+"/status",{method:"PATCH",body:JSON.stringify({status:next})});await load()}catch(error){alert(error.message);button.disabled=false}
});
$("refresh").addEventListener("click",load);$("statusFilter").addEventListener("change",render);$("blockFilter").addEventListener("change",render);
const today=new Date(),iso=d=>[d.getFullYear(),String(d.getMonth()+1).padStart(2,"0"),String(d.getDate()).padStart(2,"0")].join("-");
$("dueDate").value=iso(today);$("endDate").value=iso(today);
$("dueDate").addEventListener("change",()=>{if($("endDate").value<$("dueDate").value)$("endDate").value=$("dueDate").value});
load();