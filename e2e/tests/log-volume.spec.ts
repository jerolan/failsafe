import { withBlockedLogReads } from "../blocked-log-read.ts";
import { AxeBuilder } from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { createProject, dsnFor, expect, logIn, test } from "../harness.ts";
import { newId, post } from "../corpus.ts";

async function seed(dsn:string) {
  const trace=newId();
  const end=Math.floor(Date.now()/3600000)*3600;
  const items=[-168,-167,-24,-24,-1,0].map((offset,i)=>({timestamp:end+offset*3600,trace_id:trace,
    body:i===2?"Refund":"Checkout",level:i%2?"error":"info",attributes:{amount:{type:"integer",value:i},"sentry.service":{type:"string",value:"shop"}}}));
  expect((await post(dsn,`{}\n{"type":"log","item_count":6,"content_type":"application/vnd.sentry.items.log+json"}\n${JSON.stringify({items})}\n`)).ok).toBe(true);
  return {start:new Date((end-168*3600)*1000).toISOString(),end:new Date(end*1000).toISOString(),trace};
}

test("log volume matches every list slice at half-open boundaries",async({server,context})=>{
  const headers={cookie:await logIn(server,context)};
  const project=await createProject(server,headers);
  const {start,end,trace}=await seed(dsnFor(project,server));
  for(const [filter,expected] of [[{},5],[{query:"Checkout amount:>=1",trace,project:project.slug,service:"shop",level:"error"},2],[{query:"absent"},0],[{host:"missing"},0],[{environment:"dev"},0]] as const){
    const q=new URLSearchParams({start,end,...filter});
    for(const path of ["logs?page=1","logs/stats?"]){
      let count=0;
      q.delete("cursor");
      do {
        const r=await fetch(`${server.url}/internal/${path}&${q}`,{headers});
        expect(r.status).toBe(200);
        const data=await r.json();
        count+=data.items?.length ?? data.points.reduce((n:number,p:{count:number})=>n+p.count,0);
        if(!data.next)break;
        expect(data.next).not.toBe(q.get("cursor"));
        q.set("cursor",data.next);
      }while(true);
      expect(count).toBe(expected);
    }
  }
});

async function capture(page:Page,state:string){
  for(const colorScheme of ["light","dark"] as const)for(const width of [1200,360]){
    await page.setViewportSize({width,height:850});
    await page.emulateMedia({colorScheme});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if(width===360 && colorScheme==="dark"){
      const result=await new AxeBuilder({page}).withTags(["wcag2a","wcag2aa","wcag21a","wcag21aa","wcag22aa"]).analyze();
      expect(result.violations.map(v=>[v.id,v.nodes.map(n=>n.target)])).toEqual([]);
    }
    await page.screenshot({path:`../.tmp/evidence/563/${state}-${colorScheme}-${width}.png`,fullPage:true});
  }
}

test("log volume counts progressively, retries and selects UTC intervals",async({server,context,page,database})=>{
  const headers={cookie:await logIn(server,context)};
  const {start,end}=await seed(dsnFor(await createProject(server,headers),server));
  const path=server.url+"/organizations/acme/logs?"+new URLSearchParams({start,end});
  let release!:()=>void;
  const gate=new Promise<void>(r=>release=r);
  let calls=0;
  const requests:string[]=[];
  page.on("request",r=>{if(r.url().includes("/internal/logs"))requests.push(new URL(r.url()).pathname)});
  await page.route("**/internal/logs/stats?*",async route=>{
    if(++calls===2) await gate;
    await route.continue();
  });
  const chart=page.getByRole("region",{name:"Log volume"});
  try {
    await page.goto(path);
    await expect(page.locator(".log-list li")).toHaveCount(5);
    await expect.poll(()=>calls).toBe(2);
    expect(requests[0]).toBe("/internal/logs");
    await expect(chart).toContainText("Not counted yet");
    await capture(page,"counting");
    await withBlockedLogReads(database, async () => {
      const response = page.waitForResponse(r => r.url().includes("/internal/logs/stats?"));
      release();
      expect((await response).status()).toBe(503);
      await expect(chart.getByRole("alert")).toContainText("shorter interval");
    });
  }finally{release()}
  await capture(page,"error");
  await chart.getByRole("button",{name:"Try again"}).press("Enter");
  await expect(chart).toContainText("5 logs total");
  expect(calls).toBe(8);
  await capture(page,"normal");
  await chart.getByText("Volume values").press("Enter");
  const rows=chart.locator("tbody tr");
  await expect(rows.nth(2).locator("td")).toHaveText(["0","0","0","0","0","0","0"]);
  await expect(rows.first().locator("td")).toHaveText(["0","0","1","0","0","0","1"]);
  await chart.getByText("Volume values").press("Enter");
  const slider=chart.getByRole("slider");
  await slider.press("Home");
  await slider.press("ArrowRight");
  await expect(slider).toHaveAttribute("aria-valuenow","2");
  await slider.press("ArrowLeft");
  await slider.press("Enter");
  await expect(page.locator(".log-list li")).toHaveCount(1);
  await expect(chart).toContainText("1 log total");
  expect(Date.parse(new URL(page.url()).searchParams.get("end")!)).toBe(Date.parse(start)+3600000);
  await capture(page,"selected");
  await page.goBack();
  await expect(chart).toContainText("5 logs total");
  await chart.locator(".volume-bars span").last().click();
  await expect(page.locator(".log-list li")).toHaveCount(1);
  await page.goBack();
  await page.getByLabel("Search logs").fill("Checkout");
  await page.getByLabel("Search logs").press("Enter");
  await expect(chart).toContainText("4 logs total");
  await capture(page,"filtered");
  await page.getByLabel("Search logs").fill("missing");
  await page.getByLabel("Search logs").press("Enter");
  await expect(chart).toContainText("0 logs total");
  await capture(page,"empty");
});

test("volume reuses resolved list bounds and cancels an old count on Apply",async({server,context,page})=>{
  const headers={cookie:await logIn(server,context)};
  const dsn=dsnFor(await createProject(server,headers),server);
  await seed(dsn);
  let release!:()=>void;
  const gate=new Promise<void>(r=>release=r);
  const counts:URL[]=[];
  await page.route("**/internal/logs/stats?*",async route=>{
    counts.push(new URL(route.request().url()));
    if(counts.length===1)await gate;
    await route.continue();
  });
  try {
    const first=page.waitForResponse(r=>r.url().includes("/internal/logs?"));
    await page.goto(server.url+"/organizations/acme/logs");
    const bounds=await (await first).json();
    await expect.poll(()=>counts.length).toBe(1);
    expect(counts[0]!.searchParams.get("start")).toBe(bounds.start);
    expect(counts[0]!.searchParams.get("end")).toBe(bounds.until);
    const cancelled=page.waitForEvent("requestfailed",r=>r.url()===counts[0]!.href);
    await page.getByLabel("Search logs").fill("unrelated");
    await page.getByLabel("Search logs").press("Enter");
    await expect(page.getByText("0 logs total")).toBeVisible();
    release();await cancelled;
    expect(counts.slice(1).every(url=>url.searchParams.get("query")==="unrelated")).toBe(true);
  }finally{release()}
});

test("volume sees late commits inside fixed bounds and excludes newer events",async({server,context})=>{
  const headers={cookie:await logIn(server,context)};
  const dsn=dsnFor(await createProject(server,headers),server);
  const end=new Date(Date.now()-60000).toISOString();
  const start=new Date(Date.parse(end)-3600000).toISOString();
  const list=async()=> (await fetch(`${server.url}/internal/logs?page=1&start=${start}&end=${end}`,{headers})).json();
  const first=await list();
  expect(first.items).toEqual([]);
  const items=[-1,0,1].map(offset=>({timestamp:Date.parse(end)/1000+offset,trace_id:newId(),body:`Arrival ${offset}`,level:"info"}));
  expect((await post(dsn,`{}\n{"type":"log","item_count":3,"content_type":"application/vnd.sentry.items.log+json"}\n${JSON.stringify({items})}\n`)).ok).toBe(true);
  const q=new URLSearchParams({start:first.start,end:first.until});
  const volume=await (await fetch(`${server.url}/internal/logs/stats?${q}`,{headers})).json();
  expect(volume.points).toMatchObject([{level:2,count:1}]);
  expect((await list()).items).toMatchObject([{body:"Arrival -1"}]);
});

test("the list continues while projects load and volume waits for a free slot",async({server,page,context})=>{
  await logIn(server,context);
  let release!:()=>void;
  const gate=new Promise<void>(r=>release=r);
  await page.route("**/internal/projects",async route=>{await gate;await route.continue()});
  const requests:string[]=[];
  page.on("request",r=>{if(r.url().includes("/internal/logs"))requests.push(new URL(r.url()).pathname)});
  try {
    await page.goto(server.url+"/organizations/acme/logs?query=missing&start=now-7d");
    await expect(page.getByText("No matching logs")).toBeVisible();
    expect(requests).toEqual(Array(7).fill("/internal/logs"));
  }finally{release()}
  await expect(page.getByText("0 logs total")).toBeVisible();
});

test("custom UTC interval fits the filter and preserves exact bounds",async({server,context,page})=>{
  await logIn(server,context);
  const start="2026-12-24T23:00:00.123456789Z",end="2026-12-25T00:00:00.987654321Z";
  await page.goto(server.url+"/organizations/acme/logs?"+new URLSearchParams({start,end}));
  const interval=page.locator("select[name=start]");
  for(const width of [1200,360]){
    await page.setViewportSize({width,height:850});
    await expect(interval).toBeVisible();
    const dimensions=await interval.evaluate(el=>{
      const style=getComputedStyle(el);
      const ctx=document.createElement("canvas").getContext("2d")!;
      ctx.font=`${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
      const label=(el as HTMLSelectElement).selectedOptions[0]!.text;
      return {label,text:Math.ceil(ctx.measureText(label).width),control:el.clientWidth,available:el.clientWidth-parseFloat(style.paddingLeft)-28};
    });
    console.log("interval",width,JSON.stringify(dimensions));
    await page.getByRole("search").screenshot({path:`../.tmp/evidence/563/interval-${width}.png`});
    expect.soft(dimensions.text).toBeLessThanOrEqual(dimensions.available);
    expect.soft(dimensions.label).toBe("To 2026-12-25");
    await expect.soft(page.getByText("24 Dec 2026, 23:00:00 to 25 Dec 2026, 00:00:00 UTC")).toBeVisible({timeout:2000});
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
  await page.getByLabel("Search logs").fill("paid");
  await page.getByRole("button",{name:"Apply"}).click();
  await expect(page).toHaveURL(/query=paid/);
  const q=new URL(page.url()).searchParams;
  expect(q.get("start")).toBe(start);
  expect(q.get("end")).toBe(end);
});

for(const reason of ["stop","deadline"])test(`volume ${reason} cancels a slice and resumes after the list becomes empty`,async({server,context,page})=>{
  await logIn(server,context);
  if(reason==="deadline")await page.clock.install();
  let finishList!:()=>void,finishCount!:()=>void;
  let finishResume!:()=>void;
  const resumeGate=new Promise<void>(r=>finishResume=r);
  const listGate=new Promise<void>(r=>finishList=r);
  const countGate=new Promise<void>(r=>finishCount=r);
  const cursors:string[]=[];
  await page.route("**/internal/logs?*",async route=>{
    if(route.request().url().includes("cursor="))await listGate;
    await route.continue();
  });
  await page.route("**/internal/logs/stats?*",async route=>{
    cursors.push(new URL(route.request().url()).searchParams.get("cursor")??"");
    if(cursors.length===2)await countGate;
    if(reason==="deadline" && cursors.length===3)await resumeGate;
    await route.continue();
  });
  const volume=page.getByRole("region",{name:"Log volume"});
  try {
    await page.goto(server.url+"/organizations/acme/logs?query=absent&start=now-7d");
    await expect.poll(()=>cursors.length).toBe(2);
    await expect(volume.getByRole("button",{name:"Stop counting"})).toBeVisible();
    const cancelled=page.waitForEvent("requestfailed",r=>r.url().includes("/internal/logs/stats?")&&r.url().includes("cursor="));
    if(reason==="stop")await volume.getByRole("button",{name:"Stop counting"}).press("Enter");
    else await page.clock.fastForward(16000);
    const resume=volume.getByRole("button",{name:"Continue counting"});
    await expect(resume).toBeVisible();
    finishCount();await cancelled;
    finishList();
    if(reason==="deadline")await page.getByRole("button",{name:"Continue search"}).click();
    await expect(page.getByText("No matching logs")).toBeVisible();
    await expect(resume).toBeVisible();
    expect(cursors).toHaveLength(2);
    await volume.getByText("Volume values").click();
    await expect(volume.locator("tbody tr").first()).toContainText("Not counted yet");
    await expect(volume.locator("tbody tr").last().locator("td").last()).toHaveText("0");
    await volume.getByText("Volume values").click();
    if(reason==="stop")await capture(page,"paused");
    await resume.press("Enter");
    if(reason==="deadline"){
      await expect.poll(()=>cursors.length).toBe(3);
      await page.clock.fastForward(16000);
      await expect(volume.getByRole("button",{name:"Stop counting"})).toBeVisible();
      await page.clock.fastForward(15000);
      await expect(resume).toBeVisible();
      finishResume();
      await resume.press("Enter");
    }
    await expect(volume).toContainText("0 logs total");
    expect(cursors[2]).toBe(cursors[1]);
    expect(cursors.filter(c=>!c)).toHaveLength(1);
  }finally{finishList();finishCount();finishResume()}
});

test("volume pauses every 32 slices without truncating the total",async({server,page,context})=>{
  const headers={cookie:await logIn(server,context)};
  await seed(dsnFor(await createProject(server,headers),server));
  const calls:string[]=[];
  await page.route("**/internal/logs/stats?*",async route=>{
    calls.push(new URL(route.request().url()).searchParams.get("cursor")??"");
    await route.continue();
  });
  await page.goto(server.url+"/organizations/acme/logs?start=now-65d");
  const chart=page.getByRole("region",{name:"Log volume"});
  const more=chart.getByRole("button",{name:"Continue counting"});
  for(const count of [32,64]){
    await expect(chart).toContainText("Counting paused");
    expect(calls).toHaveLength(count);
    await expect(chart).toContainText("Not counted yet");
    await expect(chart).not.toContainText("logs total");
    await more.press("Enter");
    await expect.poll(()=>calls.length).toBeGreaterThan(count);
  }
  await expect(chart).toContainText("6 logs total");
  expect(new Set(calls).size).toBe(65);
});
