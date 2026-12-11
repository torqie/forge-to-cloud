const get = id=>document.getElementById(id);
const token=document.querySelector('meta[name=migration-token]').content;
let plan, checked=false, busy=false;
const prompt = ()=>plan ? 'IMPORT '+plan.target.database : '';
const sync = () => {
  get('check').disabled=busy||!plan||plan.attempted;
  get('export').disabled=busy||!checked||plan?.attempted;
  get('confirmation').disabled=busy||!plan?.backup||plan.attempted;
  get('import').disabled=get('confirmation').disabled||get('confirmation').value!==prompt();
};
const describe = ({host,port,database,tls})=>host+':'+port+' / '+database+' · '+tls;
async function act(action) {
  if (busy) return;
  busy=true;
  sync();
  get('status').dataset.error='false';
  get('status').textContent={plan:'Reading local configuration…',check:'Checking both databases…',export:'Exporting Forge data…',import:'Importing into Cloud. Keep this app running…'}[action];
  try {
    const response=await fetch('/operation',{method:'POST',headers:{'Content-Type':'application/json','X-Migration-Token':token},
      body:JSON.stringify({action,confirmation:get('confirmation').value})});
    const data=await response.json();
    if (data.plan) {
      plan=data.plan;
      get('source').textContent=describe(plan.source);
      get('target').textContent=describe(plan.target);
      get('phrase').textContent=prompt();
    }
    if (!response.ok) {
      if (action==='check') checked=false;
      throw new Error(data.error);
    }
    if (action==='check') checked=true;
    get('status').textContent=data.message??'Review the source and destination, then run the read-only check.';
  } catch(error) {
    get('status').dataset.error='true';
    get('status').textContent=error.message;
  } finally {busy=false; sync();}
}
for(const action of ['check','export','import']) get(action).addEventListener('click',()=>act(action));
get('confirmation').addEventListener('input',sync);
act('plan');
