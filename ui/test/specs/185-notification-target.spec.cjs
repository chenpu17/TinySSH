module.exports = {
  title:"通知点击只允许返回同一主机、标签和持久会话代次",
  async run({page,ck}) {
    const results=await page.evaluate(async()=>{
      const {NotificationTargets}=await import("/src/workspace/notification-target.ts");
      const map=new NotificationTargets();
      const orig={id:"first",host_id:"A",host_name:"project",created_at:"t1",state:"Connected",persistent:["pty","epoch1"]};
      const other={...orig,id:"second",host_id:"B"};
      const resolve=patch=>map.take(map.remember(orig),[other,{...orig,...patch}])??null;
      const id=map.remember(orig);
      const replay=[map.take(id,[other,orig]),map.take(id,[orig])??null];
      const oldest=map.remember(orig);
      for(let i=0;i<128;i++)map.remember(other);
      return [replay,resolve({persistent:["pty","epoch2"]}),resolve({created_at:"t2"}),
        resolve({state:"Disconnected"}),resolve({host_id:"B"}),map.take(oldest,[orig])??null,
        map.take(map.remember(orig),[other])??null];
    });
    ck.eq("首次点击回到原会话",results[0][0],"first");
    ck.eq("通知只消费一次",results[0][1],null);
    ["代次变化","创建时间变化","离线","主机变化","通知已淘汰","原标签已关"].forEach((label,i)=>ck.eq(label+"不切走",results[i+1],null));
  }
};
