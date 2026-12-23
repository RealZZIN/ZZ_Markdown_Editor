import fs from 'node:fs';
import path from 'node:path';

export const LICENSE_FILE_NAME='THIRD-PARTY-LICENSES.txt';

// Texts that a package ships somewhere other than its root folder, or components
// that are compiled into a package without being listed as a dependency.
const EXTRA_LICENSE_FILES={pretendard:['dist/LICENSE.txt']};
const LICENSE_CHOICES={
  elkjs:'EPL-2.0 (chosen from EPL-2.0 OR GPL-3.0-or-later). The unmodified source code is available from the address above.',
  dompurify:'Apache-2.0 (chosen from MPL-2.0 OR Apache-2.0)',
  jszip:'MIT (chosen from MIT OR GPL-3.0-or-later)'
};
const MIT_TERMS=`Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

function packageFolder(moduleId){
  const file=String(moduleId).replace(/^\0/,'').split('?')[0].split(path.sep).join('/');
  const marker=file.lastIndexOf('/node_modules/');
  if(marker<0)return'';
  const names=file.slice(marker+14).split('/');
  return file.slice(0,marker+14)+names.slice(0,names[0].startsWith('@')?2:1).join('/');
}

function describePackage(folder){
  const info=JSON.parse(fs.readFileSync(path.join(folder,'package.json'),'utf8'));
  const files=fs.readdirSync(folder).filter(name=>/^(?:licen[cs]e|copying|notice)/i.test(name)&&fs.statSync(path.join(folder,name)).isFile()).sort();
  const texts=[...files,...(EXTRA_LICENSE_FILES[info.name]||[])].map(name=>fs.readFileSync(path.join(folder,name),'utf8').trim());
  const license=typeof info.license==='string'?info.license:info.license?.type||(texts.length?'See the text below':'');
  const author=typeof info.author==='string'?info.author:info.author?.name||'';
  if(!texts.length&&license==='MIT')texts.push(`Copyright (c) ${author||`the ${info.name} authors`}\n\n${MIT_TERMS}`);
  const repository=typeof info.repository==='string'?info.repository:info.repository?.url||info.homepage||'';
  return{name:info.name,version:info.version,license:LICENSE_CHOICES[info.name]||license,source:repository.replace(/^git\+/,'').replace(/\.git$/,''),texts};
}

export function thirdPartyLicenses(){
  let base='/';
  return{
    name:'third-party-licenses',
    apply:'build',
    configResolved(config){base=config.base},
    transformIndexHtml:()=>[{tag:'link',attrs:{rel:'license',type:'text/plain',href:`${base}${LICENSE_FILE_NAME}`},injectTo:'head'}],
    generateBundle(){
      const folders=new Set([...this.getModuleIds()].map(packageFolder).filter(Boolean));
      const packages=[...folders].map(describePackage).sort((a,b)=>a.name.localeCompare(b.name)||a.version.localeCompare(b.version));
      const incomplete=packages.filter(item=>!item.texts.length);
      if(incomplete.length)this.error(`License text missing for: ${incomplete.map(item=>item.name).join(', ')}`);
      const divider='='.repeat(78);
      const sections=packages.map(item=>[divider,`${item.name} ${item.version}`,`License: ${item.license}`,item.source&&`Source: ${item.source}`,'',item.texts.join('\n\n')].filter((line,index)=>line||index===4).join('\n'));
      this.emitFile({type:'asset',fileName:LICENSE_FILE_NAME,source:`#ZZ.md includes the third-party software and fonts listed below.\nEach component remains under its own license.\n\n${sections.join('\n\n')}\n`});
    }
  };
}
