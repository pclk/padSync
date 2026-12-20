// A signed-in tablet edits a pending reading. The other client receives
// that decision before any render and can withdraw it without a model call.
import assert from "node:assert/strict";
import { BASE, devices } from "./devices.mjs";
import { api } from "./pdf-fixture.mjs";

const t=Date.now(), course="ink-course-"+t, id=t.toString(16).padStart(64,"a");
const q="sheet-"+t, a="key-"+t;
const {mac,ipad,close}=await devices();
try {
  let n=0;
  const row=(id,kind,data,parentId="")=>({id,kind,notebookId:course,parentId,data,deleted:0,hlc:t+"-000"+(++n)+"-seed"});
  const source=(name,fingerprint)=>({name,path:name,class:"lecture",fingerprint,state:"processed",modifiedAt:t,seenAt:t,size:100});
  const changes=[
    row(course,"folder",{name:"Test",createdAt:t,course:{code:"Ink",concepts:[{id:"c",label:"Calculus",week:1}]}}),
    row(q,"source",source("L1 qns.pdf","sheet")),
    row(a,"source",source("L1 solns.pdf","answer")),
    row("math-"+id,"mathreview",{id,source:a,questionSource:q,fingerprint:"answer",questionFingerprint:"sheet",
      file:"L1 solns.pdf",page:3,week:1,reason:"Corrected sign",check:"unknown",status:"pending",target:"p",
      questions:[{id:"p",quote:"Differentiate x",week:1,page:3}],choices:["-1"],image:"",
      draft:"\\(x=2\\)\n\n\\(=-1\\)",steps:[
        {tex:"x=2",choices:["x=2"],status:"confirmed"},
        {tex:"=-1",choices:["=-1","=+1"],symbols:["-","+"],rect:[0,.4,.9,1],mark:[.1,.45,.3,.55],status:"conflict"}
      ]},a)
  ];
  await api("/api/sync",{method:"POST",body:JSON.stringify({since:0,events:[],changes})});
  const settings=async(page,first=false)=>{
    await page.goto(BASE+"/sources?course="+course);
    await page.getByRole("button",{name:"Study pages",exact:true}).first().click();
    await page.getByRole("button",{name:"Inspect sources",exact:true}).click({timeout:20000});
    const dialog=page.getByRole("dialog",{name:"Inspect sources"});
    await dialog.getByText("Source quality and reuse",{exact:true}).click();
    const mode=dialog.getByLabel(/^Reference writing/);
    if (first) {
      assert.equal(await mode.inputValue(),"balanced");
      assert.equal(await dialog.getByLabel(/^Handwriting detail/).count(),0);
      await mode.selectOption("faithful");
    } else assert.equal(await mode.inputValue(),"faithful");
    return [dialog.getByLabel(/^Handwriting detail/),dialog.getByLabel(/^Handwriting verification/)];
  };
  const [detail,verification]=await settings(mac.page,true);
  assert.equal(await detail.inputValue(),"complete");
  assert.equal(await verification.inputValue(),"balanced");
  await detail.selectOption("");
  await verification.selectOption("strict");
  const [savedDetail,savedVerification]=await settings(mac.page);
  assert.equal(await savedDetail.inputValue(),"");
  assert.equal(await savedVerification.inputValue(),"strict");
  console.log("✓ Direct study is the default. Source-faithful enables handwriting and saves overrides");
  const open=async({page})=>{
    await page.goto(BASE+"/sources?course="+course);
    await page.getByRole("button",{name:/Handwriting · 1 to review/}).click({timeout:30000});
    const dialog=page.getByRole("dialog",{name:""}).filter({hasText:"Handwritten solutions"});
    await dialog.locator("summary").click();
    return dialog;
  };
  const [desktop,tablet]=await Promise.all([open(mac),open(ipad)]);
  await tablet.getByRole("button",{name:"Step 2 · conflict"}).click();
  await tablet.getByRole("img",{name:"Selected detail"}).waitFor();
  await tablet.getByRole("button",{name:"Use +",exact:true}).click();
  const edited="\\(x=2\\)\n\n\\(=+1\\)";
  assert.equal(await tablet.getByLabel("Edit solution").inputValue(),edited);
  await tablet.getByText("Approve edited solution").click();
  await desktop.getByText("Render reviewed weeks (1)").waitFor({timeout:20000});
  await desktop.locator("summary").click();
  assert.equal(await desktop.getByLabel("Edit solution").inputValue(),edited);
  await desktop.getByText("Keep image only").click();
  await ipad.page.waitForFunction(async key=>{
    const databases=await indexedDB.databases();
    for(const item of databases){
      const db=await new Promise(resolve=>{const r=indexedDB.open(item.name);r.onsuccess=()=>resolve(r.result)});
      try {
        if(!db.objectStoreNames.contains("entities"))continue;
        const row=await new Promise(resolve=>{const r=db.transaction("entities").objectStore("entities").get(key);r.onsuccess=()=>resolve(r.result)});
        if(row?.data?.decision?.action==="image")return true;
      } finally {db.close()}
    }
    return false;
  },"math-"+id,{timeout:20000});
  console.log("✓ Handwriting review synced in both directions with one pending week");
} finally {await close()}
