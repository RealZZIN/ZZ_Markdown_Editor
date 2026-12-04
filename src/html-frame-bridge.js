(()=>{
  const runtime=document.getElementById('zz-html-runtime');
  let config={frameId:'',scripts:[],events:[]};
  try{
    const binary=atob((runtime?.textContent||'').replace(/\s+/g,''));
    config=JSON.parse(new TextDecoder().decode(Uint8Array.from(binary,char=>char.charCodeAt(0))));
  }catch(error){console.error('HTML preview runtime data is invalid.',error)}
  for(const item of config.scripts||[]){
    try{Function(String(item.code||'')).call(window)}
    catch(error){console.error('HTML preview script failed.',error)}
  }
  for(const item of config.events||[]){
    const element=document.getElementById(item.id);if(!element)continue;
    try{element.addEventListener(item.event,Function('event',String(item.code||'')))}
    catch(error){console.error('HTML preview event failed.',error)}
  }
  const send=()=>{
    const root=document.documentElement,body=document.body;
    parent.postMessage({type:'zz-html-size',id:config.frameId,height:Math.max(root?.scrollHeight||0,root?.offsetHeight||0,body?.scrollHeight||0,body?.offsetHeight||0)},'*');
  };
  let objectSelected=false;
  addEventListener('keydown',event=>{
    const modifier=event.ctrlKey||event.metaKey;
    if(modifier&&event.key.toLowerCase()==='a'){
      event.preventDefault();event.stopImmediatePropagation();objectSelected=true;
      parent.postMessage({type:'zz-html-object-key',id:config.frameId,key:'select'},'*');
      return;
    }
    if(objectSelected&&(event.key==='Delete'||event.key==='Backspace')){
      event.preventDefault();event.stopImmediatePropagation();objectSelected=false;
      parent.postMessage({type:'zz-html-object-key',id:config.frameId,key:'delete'},'*');
    }
  },true);
  addEventListener('pointerdown',()=>{objectSelected=false},{capture:true});
  addEventListener('load',send);addEventListener('resize',send);
  if('ResizeObserver' in window)new ResizeObserver(send).observe(document.documentElement);
  setTimeout(send,0);setTimeout(send,250);
})();
