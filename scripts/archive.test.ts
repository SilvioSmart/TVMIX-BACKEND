import assert from "node:assert/strict";
import express from "express";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import test from "node:test";

test("Archive: published links and HLS stay immutable",async()=>{
 Object.assign(process.env,{R2_ENDPOINT:"https://example.invalid",R2_ACCESS_KEY_ID:"test",R2_SECRET_ACCESS_KEY:"test",R2_BUCKET:"test",R2_PREFIX:"media",R2_PUBLIC_URL:"https://example.invalid"});
 const rows:any[]=[];
 const key="media/originals/a.mp4";
 const empty={findMany:async()=>[]};
 const db:any={video:{findMany:async()=>[{title:"A",published:true,sourceObjectKey:key}]},archiveEntry:{
  findMany:async(q:any)=>rows.filter(r=>!q?.where?.id||q.where.id.in.includes(r.id)),
  createMany:async({data}:any)=>rows.push(...data.map((r:any)=>({...r,id:randomUUID(),trash:false}))),
  updateMany:async({where,data}:any)=>rows.filter(r=>where.id.in.includes(r.id)).forEach(r=>Object.assign(r,data))
 }};
 for(const name of ["mediaUploadSession","noticeArticle","tg9Video","homepageCarouselSlide","liveStream","staticPageContent","liveEpgItem","appearanceBrandSettings"])db[name]=empty;
 (globalThis as any).prisma=db;
 const {r2}=await import("../src/lib/r2.js");
 (r2 as any).send=async({input,constructor}:any)=>{
   assert.equal(constructor.name,"ListObjectsV2Command");
   const p=input.Prefix;
   return p==="media/"?{CommonPrefixes:[{Prefix:p+"originals/"},{Prefix:p+"hls/"}]}:p==="media/hls/"?{CommonPrefixes:[{Prefix:p+"1/"}]}:{Contents:[{Key:p.includes("hls")?p+"master.m3u8":key,Size:50}]};
 };
 const server=express().use(express.json()).use((await import("../src/routes/archive.js")).default).listen(0,"127.0.0.1");
 try{
  await once(server,"listening");
  const url="http://127.0.0.1:"+(server.address() as any).port;
  const result=await (await fetch(url)).json();
  assert.equal(result.rows.length,2);
  assert.deepEqual(result.absent,[]);
  const post=async(i:number,op:string,folder="Test")=>(await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({ids:[rows[i].id],folder,op})})).status;
  assert.equal(await post(0,"trash"),409);
  assert.equal(await post(1,"move"),409);
  assert.equal(await post(0,"move","../"),400);
  assert.equal(await post(0,"move"),200);
  assert.equal(rows[0].folder,"Test");
  assert.equal(rows[0].key,key);
 }finally{server.close()}
});
