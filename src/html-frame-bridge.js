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
  let objectSelectedAt=0;
  const requestObjectDelete=event=>{
    if(!objectSelected||Date.now()-objectSelectedAt>10000)return false;
    event.preventDefault();event.stopImmediatePropagation();objectSelected=false;
    parent.postMessage({type:'zz-html-object-key',id:config.frameId,key:'delete'},'*');
    return true;
  };
  addEventListener('keydown',event=>{
    const modifier=event.ctrlKey||event.metaKey;
    if(modifier&&event.key.toLowerCase()==='a'){
      event.preventDefault();event.stopImmediatePropagation();objectSelected=true;objectSelectedAt=Date.now();
      parent.postMessage({type:'zz-html-object-key',id:config.frameId,key:'select'},'*');
      return;
    }
    if(event.key==='Delete'||event.key==='Backspace')requestObjectDelete(event);
  },true);
  // Some controls dispatch deletion as beforeinput without a usable keydown.
  // Keep the whole-object shortcut reliable while focus stays inside the frame.
  addEventListener('beforeinput',event=>{if(/^delete/i.test(event.inputType||''))requestObjectDelete(event)},true);
  addEventListener('pointerdown',()=>{objectSelected=false},{capture:true});
  addEventListener('load',send);addEventListener('resize',send);
  if('ResizeObserver' in window)new ResizeObserver(send).observe(document.documentElement);
  setTimeout(send,0);setTimeout(send,250);
})();
