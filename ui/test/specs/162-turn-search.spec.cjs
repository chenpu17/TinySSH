module.exports={
 title:"流式检索跨虚拟化窗口、错误筛选与输入隔离",
 async run({page,ck}){
   page.setDefaultTimeout(5000);
   const id=n=>page.getByTestId(n);
   await page.setViewportSize({width:960,height:600});
   await page.locator(".tab").filter({hasText:"prod-1"}).first().click();
   await page.evaluate(()=>{
     const turns=Array.from({length:195},(_,i)=>({
       command:"job-"+i,exit_code:i===5?1:0,start:new Date(1000*i).toISOString(),
       end:new Date(1000*i+50).toISOString(),source:"human",output:[5,51].includes(i)?"回归样本":"done",output_truncated:false
     }));
     localStorage.setItem("ui.v2.blocksExtra:s-demo-0001",JSON.stringify(turns));
   });
   await id("console-mode-toggle").click();
   const input=id("stream-composer-input");
   await input.fill("draft");
   await id("turn-search-toggle").click();
   const search=id("turn-search");
   await search.fill("回归样本");
   const commands=page.locator(".sc-turn-cmd");
   await commands.filter({hasText:"job-5"}).first().waitFor();
   ck.eq("搜索包含未挂载的输出",await commands.count(),2);
   await id("turn-errors").click();
   ck.eq("只显示失败的回合",await commands.allTextContents().then(v=>v.join(",")),"job-5");
   await search.fill("absent-token");
   await id("turn-no-results").waitFor();
   await search.press("Escape");
   ck.eq("退出检索保留输入草稿",await input.inputValue(),"draft");
   await page.locator(".sc-turn-cmd").filter({hasText:"job-194"}).waitFor();
   ck.check("恢复长列表虚拟化",await commands.count()<60);
 }
};
