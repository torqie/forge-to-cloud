const get=id=>document.getElementById(id);
let plan,busy=false;
const token=document.querySelector('meta[name=migration-token]').content;
const sync=()=>{
  get('cloud-check').disabled=busy||!plan||plan.complete;
  get('confirmation').disabled=busy||!plan?.checked||plan.complete;
  get('cloud-apply').disabled=get('confirmation').disabled||get('confirmation').value!==plan.confirmation;
  get('cloud-apply').textContent=plan?.completed?.length?'Resume Cloud setup':'Create Cloud resources';
};
const show=()=>{
  const d=plan.destination;
  get('source').textContent=plan.source.repository+' · '+plan.source.branch;
  const entries=[
    'Organization: '+d.organization,
    'App: '+d.app.name+' · '+d.app.region+' · '+(d.app.php?'PHP '+d.app.php.split(':')[0]:'Cloud PHP default'),
    'MySQL '+d.database.version+': '+d.database.cluster+' / '+d.database.name,
    'Database: '+d.database.size+' · '+d.database.storageGiB+' GiB · '+d.database.backupDays+' backup days',
    d.database.publicForImport?'Public MySQL endpoint requested for import. Turn it off after the transfer.':'MySQL endpoint stays private.',
    d.bucket?'Private bucket: '+d.bucket.name+' · '+d.bucket.disk+(d.bucket.defaultDisk?' (default disk)':''):'No new object storage',
    d.cache?'Private Valkey: '+d.cache.name+' · '+d.cache.size:'No new Valkey cache',
    'App variables: '+(d.variableKeys.length?d.variableKeys.join(', '):'none')
  ];
  get('resources').replaceChildren(...entries.map(value=>{
    const li=document.createElement('li');
    li.textContent=value;
    return li;
  }));
  get('phrase').textContent=plan.confirmation;
  if(plan.completed.length) get('progress').textContent='Recorded steps: '+plan.completed.join(', ')+'. Database import and DNS are separate.';
};
async function act(action){
  if(busy) return;
  busy=true;
  sync();
  get('status').dataset.error='false';
  get('status').textContent={plan:'Reading local configuration…','cloud-check':'Checking Cloud without making changes…','cloud-apply':'Applying approved Cloud plan…'}[action];
  try {
    const response=await fetch('/operation',{method:'POST',headers:{'Content-Type':'application/json','X-Migration-Token':token},
      body:JSON.stringify({action,confirmation:get('confirmation').value})});
    const body=await response.json();
    if(body.plan) {plan=body.plan;show();}
    if(!response.ok) throw new Error(body.error);
    get('status').textContent=body.message??'Review the resources, then run the read-only preflight.';
  } catch(error) {
    get('status').dataset.error='true';
    get('status').textContent=error.message;
  } finally {busy=false;sync();}
}
get('confirmation').addEventListener('input',sync);
for(const action of ['cloud-check','cloud-apply']) get(action).addEventListener('click',()=>act(action));
act('plan');
