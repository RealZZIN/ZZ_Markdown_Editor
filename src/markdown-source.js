// Writes preview edits back into the Markdown a document was rendered from.
//
// The source is cut into top-level pieces, each tied to the preview blocks it
// renders. Pieces whose blocks still look the same keep their text exactly as
// written. A changed block is rewritten in the smallest form that renders to
// what is on screen: a text patch, then Markdown, then the block's HTML.
// Every rewrite is rendered again and compared before it is used.
//
// lex(text)          top-level Markdown tokens with their raw text
// renderBlocks(text) serialized top-level blocks of the rendered text

const CUT=/^<div data-zz-cut="(\d+)"><\/div>$/;
const BLOCK_TAG='ul|ol|li|table|thead|tbody|tr|td|th|p|blockquote|h[1-6]|pre|div|hr';
const BEFORE_BLOCK=new RegExp(`\\s*\\n\\s*(?=</?(?:${BLOCK_TAG})\\b)`,'g');
const AFTER_BLOCK=new RegExp(`(</?(?:${BLOCK_TAG})(?:\\s[^>]*)?>)\\s*\\n\\s*`,'g');
const PATCH_ATTEMPTS=12;
const EMPTY_TASK=/(?:^|\n)\s*(?:[-*+]|\d+[.)]) \[[ x]\]$/;

const inert=document.implementation.createHTMLDocument('');
function normalizedStyles(html){
  const holder=inert.createElement('div');holder.innerHTML=html;
  holder.querySelectorAll('[style]').forEach(node=>{
    const style=node.style.cssText;
    if(style)node.setAttribute('style',style);else node.removeAttribute('style');
  });
  return holder.innerHTML;
}
// Browsers type a space at the edge of a text run as a no-break space.
const singleSpaces=(text,space)=>text.replace(space==='&nbsp;'?/(?:&nbsp;|\s)+/g:/\s+/g,run=>run===space?' ':run);
// Two blocks with the same key look the same. Heading ids are generated, and
// browsers write the same content with other tags or a filler at the end.
function blockKey(html){
  if(html[0]!=='<')return html;
  let key=html.includes(' style="')?normalizedStyles(html):html;
  key=key.replace(/(<a class="zz-source-chip" href="[^"]*") title="[^"]*"/g,'$1').replace(/^<(h[1-6]) id="[^"]*"/,'<$1').replace(/\u200b/g,'')
    .replace(/<(\/?)b>/g,'<$1strong>').replace(/<(\/?)i>/g,'<$1em>').replace(/<(\/?)(?:s|strike)>/g,'<$1del>')
    .replace(/([^>\s])(?:<br>|&nbsp;|\s)+(?=<\/(?:p|h[1-6]|li|td|th)>)/g,'$1')
    // Typing on an empty checklist line replaces the space after the box.
    .replace(/(<li[^>]*>\s*(?:<p>)?<input [^>]*type="checkbox"[^>]*>)(?:&nbsp;|\s)*/g,'$1 ')
    // An empty item or cell holds a <br> only so that the caret has a place.
    .replace(/<(li|td|th)( [^>]*)?>(?:<br>|&nbsp;|\s)+<\/\1>/g,'<$1$2></$1>');
  return key.startsWith('<pre')
    // Enter in a highlighted code block can split it into one <code> per line.
    ?key.replace(/<\/code><code[^>]*>/g,'\n').replace(/\n+<\/code><\/pre>$/,'</code></pre>')
    :singleSpaces(key,'&nbsp;').replace(/(?:&nbsp;|\s)*<br>\s*/g,'<br>').replace(BEFORE_BLOCK,'').replace(AFTER_BLOCK,'$1');
}

function sourcePieces(text,lex){
  const starts=[0];
  for(let at=text.indexOf('\n');at>=0;at=text.indexOf('\n',at+1))starts.push(at+1);
  // Constructs of this editor can span blank lines that end a Markdown block.
  const closed=[...text.matchAll(/<!--\s*zz:(\w+)[\s\S]*?<!--\s*\/zz:\1\s*-->|\$\$[\s\S]+?\$\$|<(table|details|pre)\b[\s\S]*?<\/\2>/gi)].map(match=>[match.index,match.index+match[0].length]);
  const cuts=[0];
  let closedAt=0;
  const cutAt=offset=>{
    while(closedAt<closed.length&&closed[closedAt][1]<=offset)closedAt++;
    const inside=closedAt<closed.length&&closed[closedAt][0]<offset;
    if(offset>cuts[cuts.length-1]&&!inside)cuts.push(offset);
  };
  const lines=text.split('\n'),same=line=>line.replace(/\t/g,'    ').trimEnd();
  // The parser reports no token for link definitions, so skipped lines that
  // hold text become a piece of their own.
  const skipTo=(from,to)=>{while(from<to&&!lines[from].trim())from++;if(from<to)cutAt(starts[from])};
  let line=0,atLineStart=true;
  for(const token of lex(text)){
    if(token.type==='space'){if(token.raw.includes('\n'))atLineStart=true;continue}
    if(atLineStart){
      const first=same(token.raw.split('\n',1)[0]);
      let found=line;
      while(found<lines.length&&same(lines[found])!==first)found++;
      if(found===lines.length)continue;
      skipTo(line,found);cutAt(starts[found]);line=found;
    }
    const count=token.raw.split('\n').length-1;
    atLineStart=token.raw.endsWith('\n');
    line+=count;
    if(!atLineStart&&token.raw.trim()){line++;atLineStart=true}
  }
  skipTo(line,lines.length);
  return cuts.map((start,index)=>text.slice(start,cuts[index+1]));
}
function mergePieces(pieces,joinNext){
  const merged=[];let open=false;
  pieces.forEach((raw,index)=>{
    if(open)merged[merged.length-1]+=raw;else merged.push(raw);
    open=joinNext(index);
  });
  return merged;
}
// Pieces of the source with the blocks each one renders.
function readSource(text,{lex,renderBlocks}){
  let pieces=sourcePieces(text,lex),segments=null;
  for(let attempt=0;attempt<4&&!segments;attempt++){
    const marked=pieces.map((raw,index)=>index<pieces.length-1?`${raw}\n\n<div data-zz-cut="${index}"></div>\n\n`:raw).join('');
    const found=pieces.map(raw=>({raw,blocks:[]})),seen=new Set();
    let at=0,ordered=true;
    for(const html of renderBlocks(marked)){
      const cut=CUT.exec(html);
      if(!cut){found[at].blocks.push(html);continue}
      const index=Number(cut[1]);
      if(index<at)ordered=false;
      seen.add(index);at=index+1;
    }
    if(!ordered)return null;
    // A cut that did not come back on the top level was inside another block.
    if(seen.size===pieces.length-1)segments=found;
    else pieces=mergePieces(pieces,index=>index<pieces.length-1&&!seen.has(index));
  }
  if(!segments)return null;
  const whole=renderBlocks(text),cutUp=segments.flatMap(segment=>segment.blocks);
  let head=0,tail=0;
  while(head<whole.length&&head<cutUp.length&&whole[head]===cutUp[head])head++;
  if(head===whole.length&&head===cutUp.length)return segments;
  while(tail<whole.length-head&&tail<cutUp.length-head&&whole[whole.length-1-tail]===cutUp[cutUp.length-1-tail])tail++;
  // Where cutting changed the result, the pieces only make sense together.
  const before=[],after=[];let rest=[...segments],count=0;
  while(rest.length&&count+rest[0].blocks.length<=head){count+=rest[0].blocks.length;before.push(rest.shift())}
  let end=0;
  while(rest.length&&end+rest[rest.length-1].blocks.length<=tail){end+=rest[rest.length-1].blocks.length;after.unshift(rest.pop())}
  const middle={raw:rest.map(segment=>segment.raw).join(''),blocks:whole.slice(count,whole.length-end)};
  return[...before,middle,...after];
}

// For each new block, the index of the old block it still is, or -1.
function alignBlocks(previous,next){
  const match=new Array(next.length).fill(-1);
  let start=0,end=0;
  while(start<previous.length&&start<next.length&&previous[start]===next[start]){match[start]=start;start++}
  while(end<previous.length-start&&end<next.length-start&&previous[previous.length-1-end]===next[next.length-1-end]){match[next.length-1-end]=previous.length-1-end;end++}
  const rows=previous.length-start-end,columns=next.length-start-end;
  if(!rows||!columns)return match;
  if(rows*columns>4e6){
    for(let index=0;index<Math.min(rows,columns);index++)if(previous[start+index]===next[start+index])match[start+index]=start+index;
    if(rows===columns)return match;
    let from=start;
    for(let index=start;index<start+columns;index++){
      if(match[index]>=0){from=Math.max(from,match[index]+1);continue}
      const at=previous.indexOf(next[index],from);
      if(at>=0&&at<start+rows&&!match.includes(at)){match[index]=at;from=at+1}
    }
    // Only matches in reading order can keep their place.
    let last=start-1;
    for(let index=start;index<start+columns;index++)if(match[index]>=0){if(match[index]>last)last=match[index];else match[index]=-1}
    return match;
  }
  const width=columns+1,lengths=new Uint16Array((rows+1)*width);
  for(let row=rows-1;row>=0;row--)for(let column=columns-1;column>=0;column--){
    lengths[row*width+column]=previous[start+row]===next[start+column]
      ?lengths[(row+1)*width+column+1]+1
      :Math.max(lengths[(row+1)*width+column],lengths[row*width+column+1]);
  }
  for(let row=0,column=0;row<rows&&column<columns;){
    if(previous[start+row]===next[start+column]){match[start+column]=start+row;row++;column++}
    else if(lengths[(row+1)*width+column]>=lengths[row*width+column+1])row++;else column++;
  }
  return match;
}

const decodeEntities=value=>value.replace(/&nbsp;/g,'\u00a0').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&amp;/g,'&');
// Applies a plain text change to the source text around it, whatever its syntax.
function patchText(raw,before,after,accepts){
  let start=0,end=0;
  while(start<before.length&&start<after.length&&before[start]===after[start])start++;
  const entity=before.slice(0,start).match(/&[a-z]*$/);
  if(entity)start-=entity[0].length;
  while(end<before.length-start&&end<after.length-start&&before[before.length-1-end]===after[after.length-1-end])end++;
  const tail=before.slice(before.length-end).match(/^[a-z]*;/);
  if(tail&&/&[a-z]*$/.test(before.slice(0,before.length-end)))end-=tail[0].length;
  const head=before.slice(0,start),rest=before.slice(before.length-end);
  const removed=before.slice(start,before.length-end),added=after.slice(start,after.length-end);
  if(/[<>]/.test(removed+added)||head.lastIndexOf('<')>head.lastIndexOf('>'))return null;
  const left=head.slice(head.lastIndexOf('>')+1),right=rest.split('<',1)[0];
  const expected=raw.length*(start/Math.max(1,before.length)),tried=new Set();
  let attempts=0;
  // Longer surroundings first; syntax between the two sides can hide one of them.
  for(const[before,behind]of[[24,24],[8,8],[2,2],[24,0],[0,24],[4,0],[0,4],[0,0]]){
    const lead=before?left.slice(-before):'',trail=right.slice(0,behind);
    if(!removed&&!lead&&!trail)continue;
    for(const plain of [false,true]){
      const read=plain?decodeEntities:value=>value;
      const target=read(lead+removed+trail),offset=read(lead).length;
      const places=[];
      for(let at=raw.indexOf(target);at>=0;at=raw.indexOf(target,at+1))places.push(at+offset);
      places.sort((a,b)=>Math.abs(a-expected)-Math.abs(b-expected));
      for(const at of places){
        const patched=raw.slice(0,at)+read(added)+raw.slice(at+read(removed).length);
        if(tried.has(patched))continue;
        tried.add(patched);
        if(accepts(patched))return patched;
        if(++attempts>=PATCH_ATTEMPTS)return null;
      }
    }
  }
  return null;
}

// How a block is written: `escape` protects characters Markdown would read as
// syntax, `tags` writes emphasis as HTML where ** or * cannot be used.
const MARKDOWN_STYLES=[{},{escape:true},{escape:true,tags:true}];
const trimBlock=text=>text.trim().replace(/(?:\s|&nbsp;)+$/,'');
const plainElement=(node,...allowed)=>[...node.attributes].every(attribute=>allowed.includes(attribute.name));
function markdownInline(node,style,context={}){
  return[...node.childNodes].map(child=>{
    if(child.nodeType===Node.COMMENT_NODE)return`<!--${child.data}-->`;
    if(child.nodeType===Node.TEXT_NODE){
      let text=singleSpaces(child.data.replace(/\u200b/g,''),'\u00a0').replace(/&(?=#?\w+;)/g,'&amp;').replace(/<(?=[a-z/!?])/gi,'&lt;').replace(/\u00a0/g,'&nbsp;');
      if(style.escape)text=text.replace(/([\\`*_[\]~])/g,'\\$1').replace(/^(\s*)([#>+-]|=+$)/gm,'$1\\$2').replace(/^(\s*\d+)([.)])/gm,'$1\\$2');
      if(context.cell)text=text.replace(/\|/g,'\\|').replace(/\n/g,' ');
      return context.line?text.replace(/\n/g,' '):text;
    }
    if(child.nodeType!==Node.ELEMENT_NODE)return'';
    if(child.matches('template[data-preview-raw-source]'))return decodeURIComponent(child.dataset.previewRawSource);
    const inner=()=>markdownInline(child,style,context);
    const wrap=mark=>{
      const[,lead,body,trail]=inner().match(/^(\s*)([\s\S]*?)(\s*)$/);
      return body?`${lead}${mark}${body}${mark}${trail}`:lead+trail;
    };
    const plain=plainElement(child);
    if(plain&&!style.tags){
      if(child.matches('strong,b'))return wrap('**');
      if(child.matches('em,i'))return wrap('*');
      if(child.matches('del,s,strike'))return wrap('~~');
    }
    if(plain&&child.matches('code')&&!child.children.length){
      const text=child.textContent.replace(/\u200b/g,''),fence='`'.repeat(Math.max(0,...[...text.matchAll(/`+/g)].map(run=>run[0].length))+1);
      const pad=/^`|`$/.test(text)?' ':'';
      return`${fence}${pad}${context.cell?text.replace(/\|/g,'\\|'):text}${pad}${fence}`;
    }
    if(child.matches('br'))return context.line||context.cell?'<br>':child.nextSibling?'  \n':'';
    if(child.matches('a.zz-source-chip[href]')&&/^https?:[^\s<)]+$/.test(child.getAttribute('href'))){
      const href=child.getAttribute('href'),label=child.textContent.trim();
      return href.replace(/^https?:\/\/(?:www\.)?/,'').split(/[/?#]/,1)[0]===label?`\`\`${href}`:`\`\`[${label}](${href})`;
    }
    if(child.matches('a[href]')&&plainElement(child,'href','title')){
      const href=child.getAttribute('href'),title=child.getAttribute('title'),label=inner();
      if(!title&&child.textContent===href&&/^https?:/.test(href))return href;
      if(!/[\s()<>]/.test(href))return`[${label}](${href}${title?` "${title.replace(/"/g,'\\"')}"`:''})`;
    }
    if(child.matches('img[src]')&&plainElement(child,'src','alt')&&!/[()<>\n]/.test(child.getAttribute('src')))return`![${child.getAttribute('alt')||''}](${child.getAttribute('src')})`;
    const shell=child.cloneNode(false).outerHTML,close=`</${child.localName}>`;
    return shell.endsWith(close)?shell.slice(0,-close.length)+inner()+close:shell;
  }).join('');
}
const indentLines=(text,first,rest)=>text.split('\n').map((line,index)=>index?(line?rest+line:rest.trimEnd()):first+line).join('\n');
function markdownList(list,style,hint){
  const ordered=list.localName==='ol',items=[...list.children];
  if(!plainElement(list,'start')||!items.length||items.some(item=>item.localName!=='li'||!plainElement(item)))return null;
  const loose=items.some(item=>item.querySelector(':scope > p')),lines=[];
  let number=Number(list.getAttribute('start')||1);
  for(const item of items){
    const marker=ordered?`${number++}${hint.delimiter||'.'} `:`${hint.bullet||'-'} `;
    const parts=[];let inline=[];
    const flush=()=>{
      const holder=inert.createElement('div');inline.forEach(node=>holder.appendChild(node.cloneNode(true)));inline=[];
      const check=holder.querySelector(':scope > input[type="checkbox"]');
      let task='';
      if(check&&holder.firstElementChild===check){task=check.hasAttribute('checked')?'[x] ':'[ ] ';check.remove()}
      const text=trimBlock(markdownInline(holder,style));
      if(text||task)parts.push(task+text);
    };
    for(const child of item.childNodes){
      if(child.nodeType===Node.ELEMENT_NODE&&/^(?:ul|ol|p|pre|blockquote|table|h[1-6]|hr)$/.test(child.localName)){
        flush();
        // In a spaced list the box stands inside the paragraph.
        const check=child.localName==='p'&&!parts.length&&child.firstElementChild?.matches('input[type="checkbox"]')&&!child.firstChild.data?.trim()&&child.firstElementChild;
        if(check){[...child.childNodes].forEach(node=>inline.push(node));flush();continue}
        const block=markdownBlock(child,style,hint);
        if(block===null)return null;
        parts.push(block);
      }else inline.push(child);
    }
    flush();
    const line=indentLines(parts.join(loose?'\n\n':'\n'),marker,' '.repeat(marker.length)).trimEnd();
    // A checkbox without text is only read as one with a space after it.
    lines.push(EMPTY_TASK.test(line)?`${line} `:line);
  }
  return lines.join(loose?'\n\n':'\n');
}
function markdownTable(table,style){
  const rows=[...table.querySelectorAll('tr')],head=table.querySelector(':scope > thead');
  if(!plainElement(table)||!head||head.rows.length!==1||table.querySelector('table,colgroup,caption,tfoot'))return null;
  const cells=rows.map(row=>[...row.cells]);
  if(cells.some(row=>row.length!==cells[0].length)||cells.flat().some(cell=>!plainElement(cell,'align')))return null;
  const line=values=>`| ${values.join(' | ')} |`;
  const text=cells.map(row=>line(row.map(cell=>trimBlock(markdownInline(cell,style,{cell:true})))));
  const rule=line(cells[0].map(cell=>({left:':---',center:':---:',right:'---:'})[cell.getAttribute('align')]||'---'));
  return[text[0],rule,...text.slice(1)].join('\n');
}
function markdownBlock(node,style,hint){
  if(node.matches('template[data-preview-raw-source]'))return decodeURIComponent(node.dataset.previewRawSource);
  const name=node.localName;
  if(name==='p'&&plainElement(node))return trimBlock(markdownInline(node,style)).replace(/ {3,}\n/g,'  \n')||null;
  if(/^h[1-6]$/.test(name)&&plainElement(node,'id')){const text=trimBlock(markdownInline(node,style,{line:true}));return text?`${'#'.repeat(Number(name[1]))} ${text}`:null}
  if(name==='hr'&&plainElement(node))return'---';
  if(name==='ul'||name==='ol')return markdownList(node,style,hint);
  if(name==='table')return markdownTable(node,style);
  if(name==='pre'&&plainElement(node)){
    const codes=[...node.childNodes],code=codes[0];
    if(!codes.length||codes.some(child=>child.localName!=='code'||!plainElement(child,'class')||child.className!==code.className))return null;
    const language=(code.className.match(/^language-(\S+)$/)||[])[1]||'';
    if(code.className&&!language)return null;
    const text=codes.map(child=>child.textContent).join('\n').replace(/\n$/,''),longest=Math.max(2,...[...text.matchAll(/`{3,}/g)].map(run=>run[0].length));
    const fence='`'.repeat(longest+1);
    return`${fence}${language}\n${text}\n${fence}`;
  }
  if(name==='blockquote'&&plainElement(node)){
    const parts=[];
    for(const child of node.childNodes){
      if(child.nodeType===Node.TEXT_NODE&&!child.data.trim())continue;
      const block=child.nodeType===Node.ELEMENT_NODE?markdownBlock(child,style,{}):null;
      if(block===null)return null;
      parts.push(block);
    }
    return parts.length?indentLines(parts.join('\n\n'),'> ','> '):null;
  }
  return null;
}

const blankEnd=text=>!text||/\n[ \t]*\n$/.test(text);
const withBlankEnd=text=>blankEnd(text)?text:text.endsWith('\n')?`${text}\n`:`${text}\n\n`;

export function createSourceWriter(options){
  const{renderBlocks}=options;
  let known={text:null,segments:null};
  const read=text=>{
    const segments=text.trim()?readSource(text,options):[];
    segments?.forEach(segment=>{segment.keys=segment.blocks.map(blockKey)});
    return{text,segments};
  };
  // Returns the source with the preview's edits, or null when it cannot be cut
  // into pieces reliably and has to be written from the preview as a whole.
  function write(text,live){
    if(known.text!==text)known=read(text);
    const segments=known.segments;
    if(!segments)return null;
    const oldKeys=segments.flatMap(segment=>segment.keys),keyByHtml=new Map();
    segments.forEach(segment=>segment.blocks.forEach((html,index)=>keyByHtml.set(html,segment.keys[index])));
    const liveKeys=live.map(html=>keyByHtml.get(html)??blockKey(html));
    const match=alignBlocks(oldKeys,liveKeys);
    if(match.length===oldKeys.length&&match.every((at,index)=>at===index))return text;

    // Link and footnote definitions apply to the whole document.
    const definitions=segments.filter(segment=>!segment.blocks.length).map(segment=>segment.raw).join('\n');
    const definitionBlocks=definitions.trim()?renderBlocks(definitions).length:0;
    const renderKeys=source=>{
      if(!definitions.trim())return renderBlocks(source).map(blockKey);
      const keys=renderBlocks(withBlankEnd(source)+definitions).map(blockKey);
      return keys.slice(0,keys.length-definitionBlocks);
    };
    const placeOf=new Map();match.forEach((at,index)=>{if(at>=0)placeOf.set(at,index)});
    // `origin` is the place in the old source of a piece that keeps its form.
    const pieces=[];
    let oldAt=0,liveAt=0,removed=[],hidden=[];
    const rewrite=until=>{
      const paired=removed.length===until-liveAt&&removed.every(({segment})=>segment.blocks.length===1);
      // HTML the author wrote stays HTML; empty lines and earlier fallbacks do not count.
      const htmlSource=removed.length>0&&removed.every(({segment})=>{
        const raw=segment.raw.trim(),tag=raw.match(/^<[a-z][\w-]*/i)?.[0].toLowerCase();
        return!segment.fallback&&!!tag&&segment.blocks[0].startsWith(tag)&&!/^<p>(?:<br>)?<\/p>$/.test(raw);
      });
      for(let index=0;index<until-liveAt;index++){
        const html=live[liveAt+index],key=liveKeys[liveAt+index];
        const old=removed[Math.min(index,removed.length-1)],raw=old?.segment.raw||'';
        const accepts=source=>{const keys=renderKeys(source);return keys.length===1&&keys[0]===key};
        const piece={raw:null,blocks:[html],keys:[key],changed:true};
        if(paired){
          const body=raw.trimEnd(),patched=patchText(body,old.segment.keys[0],key,accepts);
          if(patched!==null){piece.raw=patched+raw.slice(body.length);piece.origin=old.index}
        }
        if(piece.raw===null&&!htmlSource&&html[0]==='<'){
          const holder=inert.createElement('div');holder.innerHTML=html;
          const hint={bullet:raw.match(/^\s*([-*+])\s/)?.[1],delimiter:raw.match(/^\s*\d+([.)])\s/)?.[1]};
          if(holder.childNodes.length===1&&holder.firstElementChild)for(const style of MARKDOWN_STYLES){
            const source=markdownBlock(holder.firstElementChild,style,hint);
            if(source===null)break;
            if(accepts(source)){piece.raw=source;break}
          }
        }
        if(piece.raw===null){piece.raw=html;piece.fallback=!htmlSource}
        pieces.push(piece);
      }
      pieces.push(...hidden);
      liveAt=until;removed=[];hidden=[];
    };
    segments.forEach((segment,index)=>{
      const count=segment.blocks.length;
      if(!count){(removed.length?hidden:pieces).push({...segment,origin:index});return}
      const place=placeOf.get(oldAt);
      const kept=place!==undefined&&segment.blocks.every((_,offset)=>placeOf.get(oldAt+offset)===place+offset);
      oldAt+=count;
      if(!kept){removed.push({segment,index});return}
      rewrite(place);
      pieces.push({...segment,origin:index});
      liveAt=place+count;
    });
    rewrite(live.length);
    joinPieces(pieces,renderKeys);
    const last=pieces[pieces.length-1];
    if(last&&last.origin===undefined){const raw=last.raw.trimEnd();last.raw=raw+(EMPTY_TASK.test(raw)?' ':'')+text.match(/\s*$/)[0].replace(/^[^\S\n]+/,'')}
    known={text:pieces.map(piece=>piece.raw).join(''),segments:pieces.map(({raw,blocks,keys,fallback})=>({raw,blocks,keys,fallback}))};
    return known.text;
  }
  // Blocks that were not neighbours before must not run into each other.
  function joinPieces(pieces,renderKeys){
    const neighbours=(left,right)=>left.origin!==undefined&&right.origin===left.origin+1;
    pieces.forEach((piece,index)=>{
      if(index<pieces.length-1&&!neighbours(piece,pieces[index+1]))piece.raw=withBlankEnd(piece.raw);
    });
    const visible=pieces.filter(piece=>piece.blocks.length);
    for(let index=0;index<visible.length-1;index++){
      const left=visible[index],right=visible[index+1];
      if(neighbours(left,right)&&!left.changed&&!right.changed)continue;
      const separate=()=>{
        const keys=renderKeys(left.raw+right.raw),at=left.blocks.length;
        return keys.length===at+right.blocks.length&&(!left.changed||keys[at-1]===left.keys[at-1])&&(!right.changed||keys[at]===right.keys[0]);
      };
      if(separate())continue;
      left.raw=withBlankEnd(left.raw);
      if(separate())continue;
      // Two lists in a row would become one, so one of them is written as HTML.
      const target=left.changed&&!right.changed?left:right;
      target.raw=withBlankEnd(target.blocks.join('\n\n'));
    }
  }
  return{write};
}
