import fs from 'node:fs/promises';
import JSZip from 'jszip';
import {parseAst} from 'vite';
import {interfaceStrings} from './ui-strings.mjs';
import {createDocxBlob,createHwpxBlob} from '../src/document-export.js';

function assert(condition,message){
  if(!condition)throw new Error(message);
}

function decodeHtmlText(value){
  return String(value)
    .replaceAll('&gt;','>')
    .replaceAll('&lt;','<')
    .replaceAll('&amp;','&')
    .replace(/&#10;/gi,'\n')
    .replace(/\\`/g,'`')
    .replace(/[ \t]+/g,' ')
    .trim();
}

function decodeJsText(value){
  return String(value).replace(/\\n/g,'\n').replace(/\\'/g,"'").replace(/\\`/g,'`').trim();
}

function translationKeyExists(block,value){
  const escaped=value.replace(/\\/g,'\\\\').replace(/'/g,"\\'").replace(/\n/g,'\\n');
  return block.includes(`'${escaped}':`);
}

function isDynamicallyTranslated(value){
  return /\$\{/.test(value)
    || /^\d+쪽$/.test(value)
    || /^\d+행 × \d+열$/.test(value)
    || /^문서 \d+개$/.test(value)
    || value.startsWith('삽입 (**bold**')
    || value.startsWith('마크다운 기호 안 불필요한 공백을 자동으로 제거합니다.')
    || value.startsWith('라이트 모드에서 흰색/밝은 글씨를 검은색 계열로,')
    || value.startsWith('이름, 점수\n민지, 95\n서준, 88');
}

async function auditTranslations(mainSource,indexSource){
  const start=mainSource.indexOf('const EN_TEXT={');
  const end=mainSource.indexOf('function translatedUiText',start);
  assert(start>=0&&end>start,'Could not locate the English translation map.');
  const translations=mainSource.slice(start,end);
  const candidates=[];
  for(const source of [mainSource,indexSource]){
    for(const match of source.matchAll(/>([^<>{}\r\n]*[가-힣][^<>{}\r\n]*)</g))candidates.push(decodeHtmlText(match[1]));
    for(const match of source.matchAll(/(?:title|aria-label|placeholder|data-tooltip)=["']([^"']*[가-힣][^"']*)["']/g))candidates.push(decodeHtmlText(match[1]));
  }
  for(const match of mainSource.matchAll(/\b(?:setStatus|showInsertDialog)\(\s*'((?:\\.|[^'\\])*)'/g))candidates.push(decodeJsText(match[1]));
  for(const match of mainSource.matchAll(/\b(?:textContent|title|placeholder)\s*=\s*'((?:\\.|[^'\\])*)'/g))candidates.push(decodeJsText(match[1]));
  for(const match of mainSource.matchAll(/\.setAttribute\(\s*'(?:title|aria-label|placeholder)'\s*,\s*'((?:\\.|[^'\\])*)'/g))candidates.push(decodeJsText(match[1]));
  for(const match of mainSource.matchAll(/\bshowInfoNotice\(\s*'((?:\\.|[^'\\])*)'\s*,\s*'((?:\\.|[^'\\])*)'/g)){
    candidates.push(decodeJsText(match[1]),decodeJsText(match[2]));
  }
  const missing=[...new Set(candidates)]
    .filter(value=>value&&/[가-힣]/.test(value))
    .filter(value=>!isDynamicallyTranslated(value)&&!translationKeyExists(translations,value));
  assert(!missing.length,`English translations missing for: ${missing.join(' | ')}`);
}

// Runs every Korean string that can reach the screen through the real
// translator, including template literals with names and counts in them.
function auditRuntimeTranslations(mainSource){
  const start=mainSource.indexOf('const EN_TEXT={'),end=mainSource.indexOf('function translateUi(');
  assert(start>=0&&end>start,'Could not locate the runtime translator.');
  const translate=new Function('uiLanguage','uiLocale',`${mainSource.slice(start,end)};return englishUiText`)('en',()=>'en-US');
  const korean=/[가-힣]/,missing=new Set();
  // Localised in place: helpers that take both languages, and tables with an English twin.
  const bilingualCall=/^(?:previewUiText|label|\w*[lL]ocalText)$/;
  const bilingualTable=/^(?:EN_TEXT|EN_PATTERNS|MATH_TEMPLATES|insertExamplePreviewExamples)$/;
  const untranslated=new Set(['한국어','맑은 고딕','가나다라마바사 012345','한글 Aa 09','외','개','오전','오후','이름, 점수&#10;민지, 95&#10;서준, 88']);
  const partial=/^(?:\u0001저장할 문서를 선택하세요\.|\u0001 형식으로|선택 문서 \u0001|\u0001 강조색|\u0001개의 서식을 \u0001할까요\?|사용자 지정 서식 \u0001개를 \u0001|하위 서식 \u0001|추가했습니다\.|불러왔습니다\.|\u0001쪽 변환 · 표 \u0001개 복원 .*|· 이미지로 보존한 페이지 \u0001쪽)$/;
  const check=text=>{
    const markup=/<[a-z][^>]*>/i.test(text);
    const parts=markup?[...text.matchAll(/(?:title|aria-label|placeholder|data-tooltip)="([^"]*)"/g)].map(match=>match[1]).concat(text.split(/<[^>]*>/)):[text];
    parts.map(part=>decodeHtmlText(part).trim()).filter(part=>korean.test(part)).forEach(part=>{
      if(untranslated.has(part)||untranslated.has(part.replace(/\n/g,'&#10;'))||partial.test(part))return;
      const done=['7','file.md'].some(value=>!korean.test(translate(part.replaceAll('\u0001',value))));
      if(!done)missing.add(part.replaceAll('\u0001','${…}').slice(0,120));
    });
  };
  const visit=node=>{
    if(!node||typeof node!=='object')return;
    if(Array.isArray(node)){node.forEach(visit);return}
    if(!node.type)return;
    if(node.type==='CallExpression'&&node.callee.type==='Identifier'&&bilingualCall.test(node.callee.name)){node.arguments.slice(2).forEach(visit);return}
    if(node.type==='VariableDeclarator'&&bilingualTable.test(node.id?.name||''))return;
    if(node.type==='ObjectExpression'){
      const names=new Set(node.properties.map(property=>property.key?.name));
      node.properties.forEach(property=>{if(!names.has(`${property.key?.name}En`))visit(property)});return;
    }
    if(node.type==='Property'){visit(node.value);return}
    if(node.type==='IfStatement'&&/uiLanguage/.test(mainSource.slice(node.test.start,node.test.end))||node.type==='ConditionalExpression'&&/uiLanguage|\benglish\b|isEnglish|documentElement\.lang/.test(mainSource.slice(node.test.start,node.test.end)))return;
    if(node.type==='BinaryExpression'&&/^[!=]==?$/.test(node.operator))return;
    if(node.type==='FunctionDeclaration'&&node.id?.name==='monthlyCalendarMarkdown')return;
    if(node.type==='SwitchCase'){visit(node.consequent);return}
    if(node.type==='Literal'){if(typeof node.value==='string'&&korean.test(node.value))check(node.value);return}
    if(node.type==='TemplateLiteral'){check(node.quasis.map(item=>item.value.cooked).join('\u0001'));visit(node.expressions);return}
    Object.keys(node).forEach(key=>{if(key!=='type')visit(node[key])});
  };
  visit(parseAst(mainSource));
  // The PDF summary has an optional middle part, so check both complete forms.
  for(const images of ['',' · 이미지로 보존한 페이지 1쪽'])check(`3쪽 변환 · 표 2개 복원 · 원본 영역 이미지 1개${images}. 글씨는 본문 16px 기준으로 크기 비율을 유지했습니다. 이미지로 보존한 부분은 글자처럼 편집할 수 없습니다.`);
  assert(!missing.size,`English translations missing for: ${[...missing].join(' | ')}`);
  assert(mainSource.includes("closest?.('.preview,#editor,#secondary-editor,.markdown-highlight,.outline-text"),'Document content must never go through the interface translator.');
}

// Every other language must cover the whole interface, with its counts and names intact.
async function auditLocales(mainSource,indexSource){
  const localeSource=await fs.readFile(new URL('../src/ui-locale.js',import.meta.url),'utf8'),folder=new URL('../src/locales/',import.meta.url);
  const strings=new Set(interfaceStrings(mainSource,indexSource));
  const codes=[...localeSource.matchAll(/\{code:'([^']+)'/g)].map(match=>match[1]);
  const files=(await fs.readdir(folder)).map(name=>name.replace(/\.json$/,''));
  assert(codes.length>0&&codes.slice().sort().join()===files.sort().join(),'The language list and src/locales do not match.');
  const placeholders=value=>[...new Set(value.match(/\{\d\}/g)||[])].sort().join();
  for(const code of codes){
    const dictionary=JSON.parse(await fs.readFile(new URL(`${code}.json`,folder),'utf8'));
    const list=(label,values)=>assert(!values.length,`${code}: ${label}: ${values.slice(0,8).join(' | ')}`);
    list('missing translations',[...strings].filter(value=>!dictionary[value]));
    list('unused translations',Object.keys(dictionary).filter(value=>!strings.has(value)));
    list('broken translations',Object.entries(dictionary).filter(([source,target])=>placeholders(source)!==placeholders(target)||(source.match(/\n/g)||[]).length!==(target.match(/\n/g)||[]).length||/[가-힣]|\(s\)/.test(target)).map(([source])=>source));
  }
}

function auditSaveMenu(mainSource,indexSource){
  const menuStart=mainSource.indexOf("const saveMenu=makeMenu([");
  const menuEnd=mainSource.indexOf('let activeMenu=',menuStart);
  assert(menuStart>=0&&menuEnd>menuStart,'Could not locate the save menu.');
  const menu=mainSource.slice(menuStart,menuEnd);
  const documentMenu=menu.indexOf('문서로 저장');
  const pdf=menu.indexOf('PDF 저장',documentMenu);
  const word=menu.indexOf('Word 저장 (.docx)',documentMenu);
  const hangul=menu.indexOf('한글 저장 (.hwpx)',documentMenu);
  assert(documentMenu>=0&&pdf>documentMenu&&word>pdf&&hangul>word,'PDF, Word, and HWPX must remain grouped under 문서로 저장.');
  assert(mainSource.includes("await import('jszip')"),'ZIP support must be loaded locally on demand.');
  assert(!/jszip[^\n]+(?:cdnjs|cdn\.jsdelivr)/i.test(indexSource),'A blocking JSZip CDN script is still present.');
}

function auditFormattingStability(mainSource,indexSource,styleSource){
  assert(styleSource.includes(':where(.app,.modal-backdrop,.file-context-menu,#tbl-ctx,.cp-panel,.saved-color-window,.saved-custom-format-window,.source-syntax-popover,.find-replace-panel) { font-family:var(--font); }'),'Dynamic application UI can fall back from Pretendard.');
  assert(styleSource.includes("--font:     'Pretendard Variable', Pretendard")&&styleSource.includes('button, input, textarea, select { font: inherit;'),'Pretendard is not the global UI font or form controls do not inherit it.');
  assert(indexSource.includes('id="fmt-bg-opacity"'),'Background opacity control is missing.');
  assert(indexSource.includes('class="opacity-number"')&&mainSource.includes('data-custom-color-opacity-number')&&mainSource.includes('data-quote-opacity-number'),'An opacity-capable palette is missing direct percentage entry.');
  assert(mainSource.includes('backgroundOpacity')&&mainSource.includes('quoteColorWithOpacity(preset.backgroundColor'),'Custom-format backgrounds do not preserve opacity.');
  assert(styleSource.includes('.custom-format-opacity[hidden] { display:none!important; }'),'Custom-format text color can incorrectly expose the background opacity control.');
  assert(styleSource.includes('.custom-format-opacity .opacity-stepper {')&&styleSource.includes('visibility:visible!important'),'Custom-format background opacity stepper can collapse or remain hidden.');
  assert(styleSource.includes('.opacity-stepper .size-up::after { border-bottom:4px solid currentColor; }')&&!styleSource.includes(".opacity-stepper .size-up::after { content:")&&!styleSource.includes(".opacity-stepper .size-down::after { content:"),'Opacity steppers still depend on encoding-sensitive arrow glyphs.');
  assert((styleSource.match(/grid-template-columns:max-content minmax\(90px,1fr\) 80px/g)||[]).length>=3&&styleSource.includes('.opacity-value { display:grid;grid-template-columns:minmax(25px,1fr) 15px 22px;'),'Background opacity rows do not share the compact value field, percent spacing, and compact slider layout.');
  assert(mainSource.includes("event.key===' '||event.code==='Space'")&&mainSource.includes("wrap.querySelector('[data-edit-guide-next]')?.click()"),'Mode tutorials cannot advance with Space.');
  assert(mainSource.includes('storedDemoIndex===null?null:Number(storedDemoIndex)'),'Feature-guide rotation still treats an empty history as the custom-format entry.');
  assert(styleSource.includes('.font-bg-opacity'),'Background opacity control styles are missing.');
  assert(mainSource.includes('function refreshColorTargetSnapshot()'),'Color target refresh guard is missing.');
  assert(mainSource.includes("if(!e.target.closest('input'))e.preventDefault()")&&mainSource.includes('Math.round(Math.max(.8,Math.min(4,Number(value)||1.8))*100)/100'),'The custom line-spacing field cannot be focused or still exposes floating-point artifacts.');
  assert(mainSource.includes('function mutateQuoteDesign('),'Quote formatting scroll guard is missing.');
  assert(mainSource.includes("type==='bg'&&pickedValue?quoteColorWithOpacity"),'Background opacity is not applied to picked colors.');
  assert(mainSource.includes("root.addEventListener('contextmenu',event=>"),'Preview background context-menu suppression is missing.');
  const opacity=indexSource.indexOf('id="fmt-bg-opacity"'),picker=indexSource.indexOf('id="bg-color-current"');
  assert(opacity>=0&&picker>=0&&opacity<picker,'Background opacity must appear above the color picker.');
  assert(indexSource.indexOf('id="clear-text-color"')>indexSource.indexOf('id="text-color-saved"'),'The regular text-color reset action is missing from the saved-color section.');
  assert(indexSource.indexOf('id="clear-bg-color"')>indexSource.indexOf('id="bg-color-saved"'),'The regular background-color reset action is missing from the saved-color section.');
  assert(!indexSource.includes('id="save-text-color"')&&!indexSource.includes('id="save-bg-color"')&&!indexSource.includes('id="save-custom-theme-color"')&&!/data-custom-color-save(?:[\s=>])/.test(mainSource),'Obsolete Save color buttons are still present.');
  assert((indexSource.match(/최근 사용 <small>우클릭으로 저장<\/small>/g)||[]).length===3&&mainSource.includes('최근 사용 <small>우클릭으로 저장</small>'),'A color palette is missing the right-click-to-save hint beside Recent colors.');
  assert(!indexSource.includes('글자색 기본')&&!indexSource.includes('배경색 기본')&&!mainSource.includes("'글자색 기본'")&&!mainSource.includes("'배경색 기본'"),'Color reset controls still use the word 기본.');
  assert(mainSource.includes('function colorTargetMath()'),'Equation color targeting is not preserved while using the palette.');
  assert(mainSource.includes("clickMoveElement?.matches?.('.zz-math')")&&mainSource.includes("&&(!range||range.collapsed||!selectedText)"),'A stale selected equation can still intercept alignment of a multi-line text selection.');
  assert(mainSource.includes("}else applyPickedColor('text','');"),'Resetting text color must remove the explicit color instead of applying a theme color.');
  assert(mainSource.includes("{id:'',name:store.folders.length?previewUiText('개별 서식'):'',collapsed:customFormatRootCollapsed}")&&mainSource.includes("const groups=[...store.folders"),'Custom-style folders are not kept above the unfiled styles.');
  assert(mainSource.includes('listItem&&previewRangeSideIsEmpty(listItem,range,true)'),'Enter at the start of a list item does not create a preceding blank item.');
  assert(mainSource.includes('listItem.before(blankItem)'),'A leading list split does not preserve list numbering.');
  assert(styleSource.includes('.font-bg-opacity input { width:100%;margin:0;accent-color:var(--t1); }'),'Background opacity does not follow the active theme text color.');
  assert(styleSource.includes('mask:url("data:image/svg+xml')&&styleSource.includes('input[type="search"]::-webkit-search-cancel-button'),'Search clear buttons are not rendered as a solid monochrome icon.');
  assert(indexSource.includes('data-opacity-step="1"')&&mainSource.includes("event.target.closest('[data-opacity-step]')"),'Opacity inputs do not use the shared custom stepper.');
  assert(mainSource.includes('function refreshSidebarImagesOnly()')&&mainSource.includes('refreshSidebarImagesOnly()'),'Image filter changes still rebuild the entire sidebar.');
  assert(mainSource.includes('const selectedCustomFormatIds=new Set()')&&mainSource.includes("action==='duplicate'")&&mainSource.includes("text/x-zz-custom-formats")&&mainSource.includes('customFormatSavedWindow?.isConnected'),'Custom-style multi-selection, duplication, folder movement, or fixed-window protection regressed.');
  assert(mainSource.includes("setData('text/x-zz-custom-format-folder'")&&mainSource.includes("store.presets.splice(index,0,...moved)")&&mainSource.includes('showDropLine(')&&styleSource.includes('.custom-format-drop-line { position:absolute')&&!styleSource.includes('.custom-format-item.is-reorder-before'),'Custom-style folders or formats lack a persistent reorder action or use a rounded item border instead of a straight insertion line.');
  assert(mainSource.includes("const groups=[...store.folders,{id:'',name:store.folders.length?previewUiText('개별 서식')")&&mainSource.includes('custom-format-folder-count'),'Custom-style folders are not kept above standalone styles with inline counts.');
  assert(mainSource.includes("['fraction','분수']")&&mainSource.includes("['arrow','화살표']")&&mainSource.includes('math-template-browser'),'The beginner equation browser is missing its structure-based categories.');
  assert(mainSource.includes('MATH_CATEGORY_GROUPS')&&mainSource.includes('math-template-groups')&&mainSource.includes("id:`greek-lower-${id}`")&&mainSource.includes("['omega','오메가'"),'The equation browser is missing hierarchical groups or individual Greek symbols.');
  assert(mainSource.includes('math-template-search-wrap')&&styleSource.includes('.math-template-search-wrap svg'),'The equation search field is missing its search icon.');
  assert(mainSource.includes("latex.replace(/\\\\placeholder\\{\\}/g,'\\\\square')"),'Equation template placeholders can still be reported as syntax errors.');
  assert(styleSource.includes('.save-format-extension { align-self:stretch;display:grid;place-items:center;'),'Save-format extension labels are not centered within their column.');
  assert(styleSource.includes('.save-format-choice-copy b { font-size:15.5px;'),'Save-format title labels are too small.');
  assert(mainSource.includes('DOCUMENT_DEFAULT_FONT_SIZE_KEY')&&mainSource.includes('data-document-default-preview')&&mainSource.includes('data-document-default-reset'),'Document default formatting settings are incomplete.');
  assert(mainSource.includes('OTHER_LANGUAGES_OPEN_KEY')&&styleSource.includes('.app-settings-group-toggle[aria-expanded="false"]'),'The list of other languages is not collapsible or does not preserve its state.');
  assert(mainSource.includes('placeholder="서식명"')&&mainSource.includes('class="custom-format-folder-add"')&&styleSource.includes('.custom-format-search-row {'),'Custom-format search and folder creation controls are not arranged together.');
  assert(styleSource.includes('--document-base-font-size:14px')&&/font-size:\s*var\(--document-base-font-size\)/.test(styleSource),'Document default font size is not connected to Preview.');
  assert(styleSource.includes('--document-line-height:1.8')&&/line-height:\s*var\(--document-line-height\)/.test(styleSource),'Document default line spacing is not connected to Preview.');
  const aboutStart=mainSource.indexOf('<section class="app-settings-group app-about"');
  const aboutEnd=mainSource.indexOf('</section>',aboutStart);
  const aboutSource=mainSource.slice(aboutStart,aboutEnd);
  assert(aboutStart>=0&&aboutEnd>aboutStart&&!aboutSource.includes('<p>'),'The About page description label is still present.');
}

function auditDomContracts(mainSource,indexSource){
  const staticIds=[...indexSource.matchAll(/\bid=["']([^"']+)["']/g)].map(match=>match[1]);
  const duplicates=[...new Set(staticIds.filter((id,index)=>staticIds.indexOf(id)!==index))];
  assert(!duplicates.length,`Duplicate static DOM ids: ${duplicates.join(', ')}`);

  const declared=new Set([
    ...staticIds,
    ...[...mainSource.matchAll(/\bid=["']([^"']+)["']/g)].map(match=>match[1])
  ]);
  const referenced=[...new Set([...mainSource.matchAll(/\$\(\s*["']([^"']+)["']\s*\)/g)].map(match=>match[1]))];
  const missing=referenced.filter(id=>!declared.has(id));
  assert(!missing.length,`DOM ids referenced by $() but never declared: ${missing.join(', ')}`);
}

function auditPerformanceGuards(mainSource){
  assert(mainSource.includes("import('./document-export.js')"),'Office exporters must remain lazy-loaded.');
  assert(mainSource.includes('function scheduleEditorVisualScroll()'),'Editor visual scroll work is not frame-coalesced.');
  assert(mainSource.includes('function schedulePreviewVisualScroll()'),'Preview visual scroll work is not frame-coalesced.');
  const enhancementStart=mainSource.indexOf('function schedulePostRenderEnhancements(');
  const enhancementEnd=mainSource.indexOf('function assignPreviewHeadingAnchors(',enhancementStart);
  const enhancement=mainSource.slice(enhancementStart,enhancementEnd);
  assert(!enhancement.includes('normalizeTableCellInlineBlocks(els.preview)'),'Table cells are normalized twice during a full preview render.');
  assert(mainSource.includes("if(state.sidebarView!=='outline')return;"),'Hidden document outlines are still rebuilt after every Preview render.');
  const outlineStart=mainSource.indexOf('function renderDocumentOutline()');
  const outlineEnd=mainSource.indexOf('let hashtagContextMenu=',outlineStart);
  const outlineSource=mainSource.slice(outlineStart,outlineEnd);
  assert(outlineStart>=0&&outlineEnd>outlineStart&&!outlineSource.includes('translateUi(els.outline)'),'Document outline still retranslates its full DOM after rendering.');
  assert(outlineSource.includes("const label=(korean,english)=>uiLanguage!=='ko'?localized(english):korean"),'Document outline does not generate localized chrome directly.');
  assert(mainSource.includes('if(mutation.target===els.preview&&mutation.addedNodes.length){roots.add(els.preview);continue}'),'Preview mutation contrast work is not batched by root.');
  assert(!mainSource.includes("if(el.hasAttribute('data-zz-exact-color'))return;")&&mainSource.includes('for(const color of layers.reverse())result=')&&mainSource.includes('if(colorCorrectEnabled)fixSpanColors(els.preview);')&&mainSource.includes('function themeRgbToHsl')&&mainSource.includes('themeHslToHex({...source,l:lightness})')&&mainSource.includes('fontWeight>=600)?3:4.5'),'Readability correction can bypass explicit colors, ignore translucent surfaces, discard the original hue, or over-correct large bold text.');
  assert(styleSource.includes('.menu > .tab[data-mode].active::after { position:absolute;right:12px;bottom:0;left:12px;height:2px;border-radius:1px;background:var(--brand)'),'Built-in theme accents do not color the main Convert/Edit/Merge tabs.');
  assert(mainSource.includes('function syncUiTranslationObserver()'),'The translation observer cannot be disabled outside English mode.');
  assert(mainSource.includes("const shouldObserve=uiLanguage!=='ko'"),'Korean mode still records unnecessary translation mutations.');
  assert(!mainSource.includes('lastVersionSignature'),'Autosave still allocates a document-sized version signature.');
  assert(mainSource.includes("import('@e965/xlsx')")&&mainSource.includes("import('mermaid')")&&mainSource.includes("import('mathlive')")&&mainSource.includes("import('katex')")&&mainSource.includes("import('./syntax-highlight-runtime.js')"),'Large optional editor modules are no longer lazy-loaded.');
  assert(mainSource.includes("matchMedia('(max-width:860px)')")&&!mainSource.includes('installMobilePreviewScrollDrag(els.preview)'),'Desktop or compact mode still installs the retired duplicate preview scroll controls.');
  assert(mainSource.includes("observe(preview,{childList:true,subtree:true})")&&!mainSource.includes("observe(preview,{childList:true,subtree:true,attributes:true})"),'Mobile preview scroll sync watches every attribute mutation.');
  assert(mainSource.includes("els.preview.addEventListener('scroll',()=>{onPreviewScroll();schedulePreviewVisualScroll()}"),'Preview scroll work is split across duplicate listeners.');
  assert(mainSource.includes('mergeSearchTimer=setTimeout')&&mainSource.includes('sidebarSearchTimer=setTimeout'),'Large file and merge searches still rebuild their full trees on every keystroke.');
  assert(mainSource.includes('convertSearchFrame=requestAnimationFrame'),'Convert search DOM filtering is not frame-coalesced.');
  assert(mainSource.includes("row.hidden=!show;row.style.display=show?'':'none'"),'Convert search hidden rows can still be forced visible by component display styles.');
  assert(mainSource.includes('workspaceSaveInFlight')&&mainSource.includes('queuedWorkspaceSnapshot')&&mainSource.includes('while(queuedWorkspaceSnapshot)')&&mainSource.includes('if(queuedWorkspaceSnapshot)startWorkspaceSaveDrain()'),'Overlapping workspace saves can still race, persist stale text, or strand a snapshot during promise settlement.');
}

function auditLifecycleStability(mainSource){
  assert(mainSource.includes("loadMermaidRuntime().then(runtime=>")&&mainSource.includes("console.warn('Mermaid render failed',error)"),'Async Mermaid failures are not contained.');
  assert(mainSource.includes('Preview enhancement stage ${currentStage+1} failed'),'Preview enhancement stages are not isolated.');
  assert(mainSource.includes('sandbox="allow-downloads allow-forms allow-modals allow-scripts"')&&!mainSource.includes('sandbox="allow-downloads allow-forms allow-modals allow-same-origin allow-scripts"'),'Uploaded HTML must stay in an opaque-origin sandbox while supporting its own controls.');
  assert(styleSource.includes('.zz-html-frame')&&styleSource.includes('pointer-events:auto')&&styleSource.includes('overflow:auto'),'Uploaded HTML interactions or its long-content scrolling are disabled by the preview stylesheet.');
  assert(mainSource.includes("const MERGE_ORDER_STORAGE_KEY='md-merge-order-v1'")&&mainSource.includes('function commitMergeListOrder()'),'Merge order cannot be rearranged or restored.');
  assert(mainSource.includes('data-merge-shift="-1"')&&mainSource.includes("grip.addEventListener('dragstart'"),'Merge order is missing pointer and keyboard-friendly controls.');
  assert(indexSource.includes('id="merge-order-list"')&&indexSource.includes('id="merge-search"'),'Merge selection and merge order are not separated for large document sets.');
  assert(indexSource.indexOf('id="merge-drop"')<indexSource.indexOf('id="merge-search"')&&indexSource.indexOf('id="merge-search"')<indexSource.indexOf('id="merge-list"'),'Merge upload, search, and document selection are not arranged in the requested order.');
  assert(indexSource.includes('id="merge-order-open"')&&indexSource.includes('id="merge-order-dialog"')&&styleSource.includes('.merge-order-dialog-card'),'Merge order is not available as a clean dialog beside the merge action.');
  assert(!indexSource.includes('id="insert-file-toggle"')&&mainSource.includes('현재 문서에 파일 삽입'),'The document insert upload is still a misleading standalone toolbar icon.');
  assert(mainSource.includes('function renderMergeOrderList()')&&mainSource.includes('mergeSelectedKeys'),'Selected merge documents do not have an independent order queue.');
  assert(indexSource.includes('id="merge-include-names"')&&mainSource.includes('function mergeNamesEnabled()')&&mainSource.includes('MERGE_INCLUDE_NAMES_KEY'),'Merge output cannot include or omit document-name headings.');
  assert(mainSource.includes("if(styleName==='color'||styleName==='background-color')")&&mainSource.includes('const color=math.style.color,background=math.style.backgroundColor'),'Equation text/background colors are not persisted through Preview serialization.');
  assert(mainSource.includes('data-zz-token="${id}"'),'Enhanced Markdown placeholders can still be auto-linked and corrupt rendered equations or embedded controls.');
  assert(mainSource.includes("const root={name:'문서',children:new Map(),files:[]}")&&mainSource.includes("file.source==='local'?'로컬':'업로드된 파일'")&&!mainSource.includes("return'루트';return file.dir||'단일문서'"),'Merge documents are not organized under a single document tree matching the file sidebar.');
  assert(mainSource.includes('hoverPreviewShowTimer=setTimeout(()=>renderMergeHoverPreview(anchor,file,context),240)')&&mainSource.includes('const fullText=String(file.text||\'\'),limit=18000')&&mainSource.includes('requestIdleCallback'),'Merge hover previews still render full documents synchronously as soon as the pointer enters a row.');
  assert(mainSource.includes("document.visibilityState==='hidden')flushWorkspaceForLifecycle()"),'Hidden tabs do not flush pending workspace recovery data.');
  assert(mainSource.includes('const settledJobs=[]')&&mainSource.includes('Promise.allSettled(jobs.slice(offset,offset+12).map(run=>run()))')&&mainSource.includes("const files=[...e.target.files]")&&mainSource.includes("e.target.value=''"),'Multi-file uploads can still abort as a batch or fail to reset the file input.');
  assert(styleSource.includes('.document-split.has-secondary #edit-split {')&&styleSource.includes('grid-template-rows:minmax(120px,var(--edit-top,1fr))')&&!styleSource.includes('grid-template-columns:minmax(120px,var(--secondary-edit-left,1fr))'),'Two-document split panes no longer respect the configured stacked inner layout.');
  assert(styleSource.includes('.missing-image-popover { position:fixed;')&&styleSource.includes('.missing-image-popover > span')&&styleSource.includes('overflow-y:auto')&&mainSource.includes('positionMissingPopover'),'Long missing-image warnings can still be clipped by the sidebar.');
  assert(mainSource.includes('mutateQuoteDesign(quote,()=>quote.style.removeProperty(property))'),'Resetting quote colors bypasses the scroll-safe mutation path.');
  assert(mainSource.includes('|(?:>[ \\t]*)+\\S|'),'Nested quote markers are not recognized by live preview Markdown.');
  assert(mainSource.includes('depth:(marker[0].match(/>/g)||[]).length'),'Nested quote depth is not preserved during preview conversion.');
  assert(mainSource.includes("type==='list'?[['background','배경색'],['marker','목록 기호']]"),'List markers do not expose color and background controls.');
  assert(mainSource.includes('setQuoteColorKind(button.dataset.quoteColorKind)'),'Reconfigured quote/list color tabs still use a stale target kind.');
  assert(styleSource.includes('.preview li::marker { color:var(--zz-list-marker-color,currentColor); }'),'List marker colors are not rendered independently.');
  assert(styleSource.includes('.preview ul:has(+ ul),.preview ol:has(+ ol)')&&styleSource.includes('.preview blockquote blockquote { margin:.08em 0 0;')&&styleSource.includes('white-space:pre-line;'),'Restarted lists or quote line breaks can still collapse into an unreadable run.');
  assert(mainSource.includes("if(!element.matches?.('span,font,mark'))continue;"),'Text-color reset can still split a block-level quote or paragraph and inject line breaks.');
  assert((mainSource.match(/modal-backdrop export-preview-backdrop/g)||[]).length>=2&&styleSource.includes('.modal-backdrop.export-preview-backdrop {')&&styleSource.includes('z-index: 23000;'),'Save and PDF preview dialogs can still appear behind floating saved-style or saved-color windows.');
  assert(mainSource.includes('function decoratePrintPageNumber(')&&mainSource.includes('data-print-page-number')&&mainSource.includes('data-print-page-format')&&styleSource.includes('.print-page-number.is-top')&&styleSource.includes('.print-page-number.is-right'),'PDF page-number controls or printed page-number placement are missing.');
  assert(mainSource.includes('if(expanded&&!pageNumberToggle.checked)pageNumberToggle.checked=true')&&mainSource.includes('data-print-page-format-preview')&&mainSource.includes('1/8 페이지')&&mainSource.includes("uiLanguage!=='ko'?localized(`${current}/${total} page`)")&&!mainSource.includes('<option value="fraction"')&&styleSource.includes('.print-page-number-details > .print-setting-label { display:block'),'Page-number details do not auto-enable, use the requested Korean/English spacing, or still expose the removed fraction-only format.');
  assert(mainSource.includes('function requireSavableDocument()')&&mainSource.includes("showInfoNotice('저장할 문서 없음','먼저 문서를 만들거나 업로드해 주세요.')")&&(mainSource.match(/if\(!requireSavableDocument\(\)\)return/g)||[]).length>=6,'Save actions can still run before a document is created or uploaded.');
  assert(mainSource.includes("$('new-doc').onclick=showNewDocumentStudio")&&mainSource.includes('const NEW_DOCUMENT_TEMPLATES=[')&&mainSource.includes('calendarRangeMarkdown')&&mainSource.includes('data-calendar-mode="range"')&&mainSource.includes('data-template-upload>템플릿 업로드')&&mainSource.includes('type="checkbox" data-template-default')&&mainSource.includes('content.innerHTML=markdownHtml(body)')&&mainSource.includes('new-document-template-card-content')&&mainSource.includes('data-calendar-year-step')&&mainSource.includes("wrap.querySelector('[data-template-preview]')?.remove()")&&!mainSource.includes('preview.innerHTML=`<div class="new-document-preview-paper"')&&!mainSource.includes('<span>NEW DOCUMENT</span>')&&styleSource.includes('.new-document-calendar-options[hidden],.new-document-calendar-options [hidden] { display:none!important; }')&&!styleSource.includes('.new-document-template-thumb::after')&&!styleSource.includes('mask-image:linear-gradient(#000 78%,transparent)'),'The document-add studio is missing rendered card previews, custom year controls, or still contains the redundant large preview and decorative effects.');
  assert(mainSource.includes('<span>**김밥</span><em>&nbsp;</em><span>**</span>')&&!mainSource.includes('<span>**김밥 </span><em> </em>'),'The syntax-spacing guide still leaves a second uncorrected space in its preview.');
  assert(mainSource.includes('const sidebarBookmarkFilters={')&&mainSource.includes('toggleSidebarBookmarksOnly(pathKey)')&&mainSource.includes('field.onpointerdown=event=>event.stopPropagation()'),'Form controls or per-folder bookmark filters can still share or lose interaction state.');
  assert(mainSource.includes('function normalizedFormLabel(control)')&&mainSource.includes('return sanitizeDocumentHtml(label.outerHTML)')&&mainSource.includes("if(styleName==='color')span.setAttribute('data-zz-exact-color','1')")&&mainSource.includes("host.setAttribute('data-zz-exact-color','1')")&&mainSource.includes("if(state.mode==='edit'&&(previewSyncTimer||previewSyncIdle))syncFromPreview()"),'Form-label colors can still be contrast-corrected or discarded after focus leaves the control.');
  assert(!mainSource.includes('<p class="form-control-note">삽입한 뒤에도 미리보기 화면에서 선택하거나 내용을 입력할 수 있습니다.</p>')&&styleSource.includes('.new-document-body > aside > label.new-document-default input {')&&styleSource.includes('.new-document-shell > footer .tool { display:inline-flex;'),'The removed form hint, flat new-document checkbox, or centered footer buttons regressed.');
  assert(mainSource.includes('data-template-status hidden aria-live="polite"')&&styleSource.includes('.new-document-shell > footer > [data-new-document-cancel] { margin-left:auto; }'),'The new-document footer description is visible or the action buttons are no longer right-aligned.');
  assert(mainSource.includes('function askCustomTemplateDetails(')&&mainSource.includes("NEW_DOCUMENT_PINNED_TEMPLATES_KEY")&&mainSource.includes("NEW_DOCUMENT_REMOVED_TEMPLATES_KEY")&&mainSource.includes("grid.oncontextmenu=event=>")&&mainSource.includes("if(template.id==='blank')item('항상 상단에 고정됨'")&&styleSource.includes('.new-document-template > small {')&&styleSource.includes('color:var(--t2)'),'Custom template metadata, pin/remove context actions, immutable blank template, or readable descriptions regressed.');
  assert(styleSource.includes('.custom-template-details-fields textarea { height:88px;min-height:88px;max-height:88px;')&&styleSource.includes('resize:none;font:500 13px/1.5 var(--font)'),'The custom-template description can still inherit the monospace editor font or expose a resize handle.');
  assert(styleSource.includes('body.custom-theme .custom-template-details-fields textarea::placeholder')&&styleSource.match(/\.template-folder-add[^}]*color:color-mix/),'The custom template description placeholder or folder-add icon lacks its intended subdued theme color.');
  assert(styleSource.includes('.new-document-body nav .template-folder-add:hover')&&styleSource.includes('border:1px solid var(--b1);background:var(--s1)'),'The clean new-document folder-add control styling regressed.');
  assert(mainSource.includes("if(!label.textContent.trim())label.textContent='항목';")&&!mainSource.includes("label.textContent=label.textContent.trim()||'항목'"),'Blurring a formatted form label can still flatten and discard its inline formatting.');
  assert(mainSource.includes("root.classList.add('print-nup-root')")&&mainSource.includes('await renderNupPrintSheets(source,scale,pagesPerSheet,root'),'Single-page PDF preview can still fall back to one continuous, unpaginated sheet.');
  assert(styleSource.includes('grid-template-columns:minmax(0,1fr) 210px')&&styleSource.includes('.print-settings-panel'),'PDF detail settings are not kept in a compact right-side panel.');
assert(styleSource.includes('.document-pane > #edit-split > .preview-box .preview')&&styleSource.includes('overflow-y:scroll!important;scrollbar-gutter:stable!important'),'A code-only HTML document can lose its document preview scrollbar.');
assert(styleSource.includes('.feature-guide-format-choice > div { display:flex;flex-direction:column')&&styleSource.includes('.feature-guide-before-after > div { display:grid;justify-items:center'),'Custom-format guide previews can lose centered or stacked layout.');
  assert(mainSource.includes("meaningful(range.toString())!==meaningful(host.textContent)"),'Replacing a selected background can still create nested color wrappers.');
  assert(mainSource.includes('function updatePreviewSelectionColors(range)'),'Selected text colors are not reflected in the toolbar chips.');
  assert(mainSource.includes("'글자색 초기화'")&&mainSource.includes("'배경색 초기화'")&&mainSource.includes('data-saved-custom-format-reset="text"')&&mainSource.includes('data-saved-custom-format-reset="bg"'),'Saved custom styles are missing explicit text/background reset actions.');
  assert(mainSource.includes("['right','bottom'].forEach(edge=>"),'Saved custom styles do not have full-edge resize handles.');
  assert(mainSource.includes("'letterSpacing','textAlign'")&&mainSource.includes('data-custom-align="left"')&&mainSource.includes('data-custom-control="letterSpacing"'),'Custom styles are missing icon alignment controls or letter spacing.');
  assert(mainSource.includes('data-custom-letter-step="1"')&&mainSource.includes('<span class="custom-format-unit">%</span>')&&mainSource.includes("letterSpacingUnit:'percent'")&&mainSource.includes('data-custom-folder-add')&&mainSource.includes("customFormatId('folder')"),'Custom style editing is missing percent-based spacing, its matching stepper, or inline folder creation.');
  assert(mainSource.includes('data-list-format="cancel"')&&mainSource.includes('data-quote-loss="cancel"'),'Markdown list/quote formatting prompts cannot be cancelled to keep literal markers.');
  assert(!mainSource.includes('button.onpointerup=event=>')&&mainSource.includes('button.onclick=event=>{event.preventDefault();apply()}'),'Inline typing formats still have competing pointer and click handlers.');
  assert(mainSource.includes('svHandle.style.backgroundColor=color')&&mainSource.includes('syncColorSliders(type,nextColor)'),'Color picker handles do not track the chosen color and position.');
  assert(mainSource.includes('function cleanupPreviewFormattingDebris()')&&mainSource.includes("querySelectorAll('li')")&&mainSource.includes("cleanupPreviewFormattingDebris();syncFromPreview()"),'Deleted highlights or empty quote/list fragments can remain in Preview.');
  assert(mainSource.includes('function showMergeCompleteNotice(')&&mainSource.includes('function requireMergeSelection(')&&mainSource.includes('selected?.length>=2')&&styleSource.includes('.merge-complete-chime'),'Merge completion design or its two-document minimum regressed.');
  assert(styleSource.includes('background:#111110;color:#fff;font-size:12.5px;font-weight:700')&&styleSource.includes('.feature-guide-apply-scene { position:relative;display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:9px;min-height:50px;padding:7px 10px;'),'Merge confirmation or compact custom-format preview styling regressed.');
  assert(mainSource.includes('function nextMergedDocumentName()')&&mainSource.includes('merged-markdown (${index++}).md'),'Repeated merges can still overwrite the existing merged document.');
  assert(mainSource.includes('function renderEmbeddedNotebook(')&&mainSource.includes('zz:notebook')&&mainSource.includes("cell?.cell_type==='markdown'")&&mainSource.includes("name:'기타 파일'")&&mainSource.includes("pathKey==='기타 파일'")&&mainSource.includes("state.assetRoots[path]=mdExt.test(f.name)?'업로드된 파일':'기타 파일'"),'Jupyter notebooks or the fixed Other files library regressed.');
  assert(mainSource.includes("item('닫기',()=>{state.assets.delete(path);delete state.assetRoots[path];renderList();scheduleWorkspaceSave()}")&&styleSource.includes('@container workspace (max-width: 1050px)')&&styleSource.includes('.home-side-stack { height:auto;grid-template-columns:repeat(2,minmax(0,1fr));'),'Other-file closing or workspace-width responsive layouts regressed.');
  assert(mainSource.includes("payload={text:fencedCodeMarkdown(source,'plaintext'),language:'plaintext'}")&&mainSource.includes('await insertFilesIntoDocument([file])'),'Dropped notebook/code/text files can regress to unstructured document text.');
  assert(mainSource.includes('data-zz-exact-color="1"')&&mainSource.includes('commonAncestorContainer?.isConnected'),'Exact text colors or stale color-selection protection regressed.');
  assert(indexSource.includes('format-group format-group-size')&&indexSource.includes('format-group format-group-emphasis')&&indexSource.includes('format-group format-group-alignment')&&styleSource.includes('.format-row { display:contents; }')&&styleSource.includes('.format-group {'),'Responsive formatting toolbar groups regressed.');
  assert(mainSource.includes('sandbox="allow-downloads allow-forms allow-modals allow-scripts"')&&mainSource.includes("getAttribute('sandbox')==='allow-downloads allow-forms allow-modals allow-scripts'"),'Interactive embedded HTML lost form, script, dialog, or download support.');
  assert(styleSource.includes('.code-block[style*="height"] { padding-bottom:18px; }')&&styleSource.includes('.code-block[style*="height"] > pre { height:100%!important;max-height:none; }')&&styleSource.includes('.code-block.code-wrap-full > pre { width:100%;max-width:100%;min-height:0;max-height:none;overflow:auto;'),'Resized code blocks can lose their internal scrollbar or overlap it with the resize handle.');
  assert(styleSource.includes('.app:is(.mode-convert,.mode-merge) .workspace { overflow-y:auto;')&&mainSource.includes('nupPageCache,6'),'Small-screen merge/convert scrolling or bounded PDF preview rendering regressed.');
  assert(mainSource.includes('class="feature-guide-apply-scene"')&&mainSource.includes('class="feature-guide-drag-text"')&&!mainSource.includes('현재 드래그한 텍스트의 서식을 저장합니다.</span>'),'The custom-format guide single-scene example or compact choices regressed.');
  assert(styleSource.includes('@keyframes custom-format-guide-selection')&&styleSource.includes('@keyframes custom-format-guide-chip')&&styleSource.includes('.feature-guide-format-choice > div { display:flex;flex-direction:column;justify-content:center;align-items:center;'),'The custom-format guide animation or non-interactive centered choice cards regressed.');
  assert(styleSource.includes('.custom-format-color-panel {')&&styleSource.includes('position:fixed;')&&mainSource.includes('positionColorPanel(button)'),'The custom-style color picker no longer opens as a floating palette.');
  assert(mainSource.includes('<span class="custom-format-unit">px</span>')&&styleSource.includes('.custom-format-editor-rows { display:grid;grid-template-columns:max-content minmax(0,1fr);'),'Custom style size units or the top/bottom section alignment regressed.');
  assert(mainSource.includes("preferredLeft=buttonRect.right+gap;"),'Text and background color pickers no longer open immediately beside their controls.');
  assert(styleSource.includes('--brand:    #2b7a5c;')&&styleSource.includes('--brand:  #a7b09d;')&&styleSource.includes('--on-brand:#171917;')&&styleSource.includes('body { --accent:var(--ink);'),'Light and dark themes do not use their accent pair.');
  assert(/\.table-delimiter-options label \{/.test(styleSource)&&!/\.table-delimiter-options label[^{]*\{[^}]*background/.test(styleSource),'Delimiter choices reverted to the heavy pill-chip layout.');
  assert(mainSource.includes('class="table-delimiter-info"')&&mainSource.includes('각 줄을 같은 칸 수로 가장 잘 나누는 구분자를 자동으로 찾습니다.')&&mainSource.includes('data-document-default-line-height><i>배</i>'),'Delimiter help or the unit for multiplier-based line spacing is missing.');
  assert(styleSource.includes('width:min(270px,calc(100vw - 16px))')&&styleSource.includes('.cp-section:not(.recent-colors) > .cp-swatches')&&mainSource.includes('MAX_CSAVE=64'),'Custom color palettes do not stay within the viewport or retain scrollable saved colors.');
  assert(styleSource.includes(".cp-section summary::after { content: '▸'; color: var(--t3); font-size: 12px; }"),'Color palette disclosure icons are smaller than the requested size.');
  assert(mainSource.includes('class="app-settings-head"')&&mainSource.includes('class="ac-tabs app-settings-categories"')&&mainSource.includes('data-settings-theme="custom"')&&styleSource.includes('.app-settings-main {'),'Settings do not share the categories and rows of the options panel.');
  assert(mainSource.includes("['backup','백업']")&&mainSource.includes('data-settings-panel="backup"')&&mainSource.includes('data-backup-section="settings"')&&mainSource.includes('data-backup-section="customFormats"'),'Settings backup is not separated into its own tab with selectable sections.');
  assert(!mainSource.includes("previewUiText('격리 실행','Sandboxed')"),'HTML embeds still expose the unwanted sandbox label.');
  assert(mainSource.includes('data-settings-search')&&mainSource.includes('const filterSettings=()=>')&&mainSource.includes('data-settings-search-empty')&&mainSource.includes('aria-label="설정 검색"'),'Settings search is missing or does not restore category filtering.');
  assert(mainSource.includes('class="check-row" title="${htmlEsc(name)}"')&&mainSource.includes('class="zip-file-details"')&&styleSource.includes('.zip-file-list .merge-name')&&styleSource.includes('overflow-x: hidden'),'ZIP document rows do not expose the full file name on hover or can still force horizontal scrolling.');
  assert(styleSource.includes('.zip-select-tools { display: flex; justify-content: flex-end;')&&!mainSource.includes("className:'zip-default',trailing:'✓',action:saveChangedZip"),'ZIP selection tools are not right-aligned or Changed documents only still looks preselected.');
  assert(!mainSource.includes("{heading:'ZIP에 포함'}")&&mainSource.includes("checkbox:true,checked:()=>zipIncludeImages,action:setZipIncludeImages"),'ZIP menu still has the old heading or lacks the image-inclusion checkbox.');
  assert(mainSource.includes('function movePreviewCaretAcrossTableCell(')&&mainSource.includes('tableCellEdgeTextNode(target,atEnd)'),'Arrow navigation can still leave the caret on a phantom table-cell boundary.');
  assert(!mainSource.includes('<span class="table-delimiter-title">구분자 · 여러 개 선택 가능</span>'),'The redundant delimiter heading is still visible.');
  assert(mainSource.includes('class="recovery-date"')&&mainSource.includes('class="recovery-time"')&&mainSource.includes('class="recovery-count"'),'Recovery date, time, and document count are not independently emphasized.');
  assert(mainSource.includes("classList.toggle('has-no-document',!primaryFile)")&&mainSource.includes("classList.toggle('has-empty-document',!els.editor.value.trim())")&&styleSource.includes('.document-split:is(.has-no-document,.has-empty-document) .preview-box .preview'),'Empty Preview or Markdown panes still reserve a scrollbar gutter.');
  assert(mainSource.includes("classList.toggle('is-empty-document'")&&styleSource.includes('.document-pane.is-empty-document :is(.preview,textarea)::-webkit-scrollbar')&&styleSource.includes('scrollbar-width:none!important'),'Empty document panes can still display native scrollbar tracks or buttons.');
  assert(styleSource.includes('Refined editor surfaces shared by single and two-document split modes.')&&styleSource.includes('.document-split.has-secondary .document-pane.active .document-pane-head'),'The refined document editor surfaces do not cover both single and two-document split modes.');
  assert(styleSource.includes('.document-split .editor-box .markdown-editor-layer textarea { background:transparent; }'),'The refined editor background obscures the Markdown syntax layer.');
  assert(styleSource.includes('.table-data-preview-scroll {')&&mainSource.includes("current!==saved[attr]&&current!==written[attr]")&&mainSource.includes('refreshDocumentDefaultLineHeightUi();setLineHeightUi('),'Table preview separation or bidirectional UI localization regressed.');
  assert(mainSource.includes("if(el.dataset.movable==='guide'||SAVED_MOVE_GUIDES.includes(el.title))el.removeAttribute('title');")&&(mainSource.match(/clearMovableState\((?:root|copy)\)/g)||[]).length===3,'Drag hints of the preview can be saved into the document as titles.');
  assert(mainSource.includes('convertPreviewSnapshot=[];mergePreviewSnapshot=[];lastRenderedMarkdownText=null;')&&mainSource.includes('els.secondaryPreview._zzRenderText=null;'),'Changing the UI language can leave previews in the previous language.');
  assert(mainSource.includes('MARKDOWN_HIGHLIGHT_PLAIN_THRESHOLD=750_000')&&mainSource.includes("setMode('edit');scheduleMarkdownHighlight(els.editor.value);scheduleLineNumbers()"),'Opening or loading a long document can still lose Markdown syntax highlighting.');
  assert(styleSource.includes('max-height:min(320px,40vh);resize:vertical;'),'Delimited table input can still be resized beyond the viewport.');
  assert(styleSource.includes('.preview > :first-child { margin-top:0; }'),'The first Preview heading can still create excessive top spacing.');
  assert(styleSource.includes('.hide-preview-heading-dividers .preview h1 { margin-bottom:.28em; padding-bottom:0; }')&&styleSource.includes('.hide-preview-heading-dividers .preview h2 { margin-bottom:.28em; padding-bottom:0; }'),'Hidden Preview heading dividers still leave divider-sized spacing behind.');
  assert(!mainSource.includes('if(directCaretNode)return false;')&&mainSource.includes("if(/^\\s*---\\s*$/.test(text))"),'A horizontal rule typed into an empty Preview can still be skipped.');
  assert(mainSource.includes('textarea rows="1" wrap="off" data-find-field')&&mainSource.includes('input.title=input.value')&&styleSource.includes('.find-replace-fields :is(textarea,input[type="text"])::-webkit-scrollbar'),'Long find queries cannot be scrolled or inspected in full.');
  assert(mainSource.includes('previewIsPaged(live)?await buildScreenPrintPages(live')&&mainSource.includes('node!==root.childNodes[index]')&&mainSource.includes('function pageBreakSourceEdit('),'Paged preview, PDF pagination or safe incremental preview rendering is missing.');
  assert(mainSource.includes("if(editor.value&&!layer.firstChild")&&mainSource.includes('requestAnimationFrame(syncMarkdownHighlightScroll)'),'The Markdown syntax layer can remain blank after synchronized split scrolling.');
  assert(styleSource.includes('font-family: var(--document-font) !important;')&&styleSource.includes('font-family:inherit!important;'),'Inline font remnants can still break blockquote typography.');
  assert(styleSource.includes('.find-replace-fields :is(textarea,input[type="text"])::placeholder { color:color-mix(in srgb,var(--t3) 66%,transparent);opacity:1; }'),'Find/replace placeholder text is still too visually prominent.');
  assert(mainSource.includes("classList.toggle('external-file-drag',els.sidebar.contains(e.target))")&&mainSource.includes("localized('Drop to add files'):'여기에 놓아 파일 추가'")&&styleSource.includes('.sidebar.external-file-drag .file-list::before'),'Dragging external files over the sidebar has no visible localized drop feedback.');
  assert(mainSource.includes('function modalKeyboardButtons(modal)')&&mainSource.includes("['ArrowLeft','ArrowUp','ArrowRight','ArrowDown'].includes(event.key)"),'Modal action buttons do not support arrow-key navigation and Enter activation.');
  assert(mainSource.includes('const root=common.nodeType===Node.TEXT_NODE?common.parentElement:common;')&&mainSource.includes('document.createTreeWalker(root,NodeFilter.SHOW_TEXT'),'Preview selection formatting still scans the entire document and can freeze long files.');
  assert(mainSource.includes("savedOption('md-option-preview-heading-dividers',true)")&&mainSource.includes('id="enable-preview-heading-dividers" checked')&&styleSource.includes('.hide-preview-heading-dividers .preview :is(h1,h2)'),'Preview heading dividers are not configurable or do not default to enabled.');
  assert(mainSource.includes("const editableBlocks=[...caretTarget.querySelectorAll('p,li,h1,h2,h3,h4,h5,h6')]")&&mainSource.includes('placeCaretAtPreviewEnd(editableTarget)'),'Quote headings can still leave the caret on the outer blockquote and lock Preview editing.');
  assert(mainSource.includes('const previousView=currentEditView();')&&mainSource.includes('if(view!==previousView)requestAnimationFrame(()=>requestAnimationFrame'),'Switching a single document into split view does not preserve its current scroll position.');
  assert(styleSource.includes('.busy-notice { position:fixed;inset:0;')&&styleSource.includes('.busy-notice-spinner { width:30px;height:30px;'),'Document loading is not presented as a centered modal overlay with a visible spinner.');
  assert(indexSource.includes('<h1>#ZZ</h1>')&&!indexSource.includes('home-section-number')&&indexSource.includes('<h2>파일 업로드</h2>')&&styleSource.includes('Refined home workflow: quiet surfaces, clear primary and secondary actions.')&&styleSource.includes('.home-dashboard { min-height:560px;'),'The home workspace hierarchy or requested labels regressed.');
  assert(indexSource.includes('id="home-merge-order-open"')&&indexSource.includes('id="home-uploaded-files"')&&indexSource.includes('<select class="output-ext pending" id="home-output-ext"'),'Home merge ordering, uploaded-file disclosure, or output format selection is missing.');
  assert(!indexSource.includes('id="convert-edit-selected"')&&!indexSource.includes('id="convert-merge-selected"')&&mainSource.includes('chooseMultipleConversionOutput(format)')&&mainSource.includes('exportConvertedZip(files,format,base)'),'Conversion still exposes unrelated Edit/Merge actions or lacks multi-document output handling.');
  assert(!mainSource.includes('preparedPdfDocuments')&&!mainSource.includes('function removeSelectedConvert')&&mainSource.includes('if(files.length)return runSelectedConvert();'),'Conversion save shortcuts still depend on stale prepared-document state or removed actions.');
  assert(mainSource.includes('해당 문서의 이미지 문법도 함께 제거됩니다.')&&mainSource.includes("imageKeysFor(ref,doc).some"),'Deleting a sidebar image can still leave its Markdown reference behind.');
  assert(mainSource.includes('복구하지 않아도 이 기록은 브라우저 저장소를 지우기 전까지 남아 있습니다.'),'The workspace recovery explanation is missing the concise wording.');
  assert(styleSource.includes('.saved-custom-format-resizer.right')&&styleSource.includes('.saved-custom-format-resizer.bottom'),'Saved custom style resize handles are not visible on both edges.');
  assert(mainSource.includes('matchingHosts.forEach(item=>'),'Background reset does not clear every matching nested wrapper in one pass.');
  assert(mainSource.includes("styleName==='background-color'||meaningful(element.textContent)===meaningful(range.toString())"),'Background reset can still split a highlighted run and leave colored side caps.');
  assert(mainSource.includes("if(styled&&(styleName==='background-color'||meaningful(element.textContent)===meaningful(range.toString())))"),'Text color reset still fails when bold or underline changes the selection boundary.');
  assert(!mainSource.includes('<p>현재 문서에 저장되지 않은 수정사항이 있습니다. 계속하기 전에 어떻게 처리할까요?</p>'),'The unwanted unsaved-changes prompt sentence is still present.');
  assert(styleSource.includes('#tbl-ctx .tbl-ctx-group'),'The table context menu is not visually grouped.');
  assert(!mainSource.includes('class="tbl-ctx-label"'),'The table context menu still shows small section labels.');
  assert(mainSource.includes("submenu('합치기 · 나누기'")&&mainSource.includes("submenu('정렬'")&&mainSource.includes("submenu('행 · 열 추가'")&&mainSource.includes("submenu('삭제'"),'The table context menu is missing progressive submenus.');
  assert(!mainSource.includes("submenu('표 작업'")&&mainSource.includes('<button data-op="reset-shape">표 형태 초기화</button>'),'Duplicate table cut/copy actions still occupy a submenu instead of a direct shape reset.');
  assert(styleSource.includes('width:168px')&&styleSource.includes('left:calc(100% + 8px)'),'Table submenus do not open beside the main menu.');
  assert(mainSource.includes("row.addEventListener('mouseenter',open)"),'Table submenus still require a click instead of pointer hover.');
  assert(mainSource.includes("setTimeout(()=>row.classList.remove('open'),220)")&&styleSource.includes('.tbl-ctx-submenu-row.open::after'),'Table submenus can disappear while crossing the pointer gap.');
  assert(mainSource.includes('function previewQuoteColorValue(')&&mainSource.includes('function commitQuoteColorInteraction('),'List and quote color drags still resync the whole document on every pointer update.');
  assert(mainSource.includes('formatMenuScrollSnapshot=pickerScrollSnapshot')&&mainSource.includes('formatScrollSnapshot=pickerScrollSnapshot'),'Opening list or quote colors can reuse a stale scroll snapshot from a previous target.');
  assert(mainSource.includes('formatScrollRestoreToken')&&mainSource.includes('restoreToken!==formatScrollRestoreToken'),'A delayed formatting restore can overwrite the scroll position of a newly opened list color target.');
  assert(mainSource.includes('quoteColorTarget?.scrollSnapshot')&&mainSource.includes('quoteSnapshot||formatScrollSnapshot'),'List and quote palette events can fall back to a stale generic formatting snapshot.');
  assert(mainSource.includes('function refreshQuoteColorScrollSnapshot(')&&mainSource.includes('snapshot.anchor=null;snapshot.anchorTop=null'),'List color adjustments do not lock the exact live scroll position before each change.');
  assert(mainSource.includes('function restoreQuoteColorScroll(')&&mainSource.includes('if(quoteColorDrag)beginQuoteColorInteraction()'),'List color drags do not directly lock and restore the live preview scroll position.');
  assert(!mainSource.includes('if(quoteColorDrag){quoteColorInteraction=null;beginQuoteColorInteraction(true)}'),'Hue dragging still discards the active quote color transaction and restores a stale color.');
  assert(mainSource.includes("const text=host.textContent.replace(/\\b(?:StartFragment|EndFragment)\\b/gi,'')"),'Copying a mixed text/equation selection still drops equation syntax from plain text.');
  assert(mainSource.includes("block.nextElementSibling?.matches('table')"),'An empty paragraph immediately before a table cannot be removed.');
  assert(mainSource.includes('quoteColorTarget.values?.set')&&mainSource.includes('const saved=quoteColorTarget.values?.get(kind)'),'Quote/list color tabs do not preserve their latest edited values.');
  assert(mainSource.includes('id="option-search"')&&mainSource.includes('data-option-group')&&mainSource.includes('function filterOptions('),'Editor options are missing searchable categories.');
  assert(mainSource.includes('placeholder="기능 찾기"')&&mainSource.includes("'기능 찾기':'Find a feature'"),'Option search wording is still redundant with the panel title.');
  assert(mainSource.includes('function enableOptionsPanelDrag(')&&mainSource.includes("md-options-panel-position"),'Editor options panel cannot be dragged or restore its position.');
  assert(mainSource.includes('let top=beside?rect.top')&&mainSource.includes('edge.right+gap'),'Option previews are not aligned directly beside their option row.');
  assert(mainSource.includes('positionOptionPreview(activeOptionPreviewLabel)')&&mainSource.includes('function positionOptionPreview('),'Option previews do not follow the options panel while it is dragged.');
  assert(styleSource.includes('.option-example-head { display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:5px;'),'Option preview headings are spaced too far from their descriptions.');
  assert(!mainSource.includes('installMobilePreviewScrollDrag(els.preview)')&&styleSource.includes('.mobile-preview-hscroll,.mobile-preview-vscroll { display:none!important; }'),'Compact Preview must retain only the original scrollbar instead of creating a second mobile control.');
  assert(mainSource.includes("handle.classList.add('table-move-handle');")&&mainSource.includes('table.appendChild(handle);')&&!mainSource.includes('host.appendChild(handle);')&&styleSource.includes('.preview table:has(.table-move-handle) { margin-top:22px; }')&&styleSource.includes('.preview table > .block-move-handle.table-move-handle { top:-20px!important;left:auto!important;right:0!important;width:18px!important;height:18px!important;')&&!styleSource.includes('padding-left:26px!important;'),'The table move handle must be attached to the table itself at the upper-right without shifting the first cell.');
  assert(styleSource.includes('.tbl-resize-handle.column-highlight { background:transparent;opacity:1; }')&&styleSource.includes(':is(.tbl-resize-handle,.tbl-row-resize-handle):is(:hover,:active,.dragging)::after'),'Table resize hit areas can still render as thick solid bars.');
  assert(styleSource.includes('.tbl-resize-handle::after { content:\'\';position:absolute;top:0;bottom:0;left:50%;width:2px;transform:translateX(-50%)')&&styleSource.includes('.tbl-row-resize-handle::after { content:\'\';position:absolute;left:0;right:0;top:50%;height:2px;transform:translateY(-50%)'),'Table resize indicators must remain visible, centered, and consistently 2px thick.');
  assert(mainSource.includes('ZZ_EMERGENCY_WORKSPACE_KEY')&&mainSource.includes('writeEmergencyWorkspace();')&&mainSource.includes('readEmergencyWorkspace()'),'Rapid reloads can lose the latest workspace before IndexedDB autosave completes.');
  assert(mainSource.includes('retainedRecoverySnapshot')&&mainSource.includes('const snapshot=retainedRecoverySnapshot||(state.files.length?null:'),'Dismissing startup recovery can still make its snapshot disappear from Version history.');
  assert(mainSource.includes('for(const file of new Set([state.files[state.active],documentSplitState.secondaryFile]))await saveVersionSnapshotForFile(file)')&&mainSource.includes('replaceDocumentText(file,text)')&&mainSource.includes('els.secondaryPreview._zzRenderText=null;\n  if(documentSplitState.secondaryView'),'The document on the right is not recorded in, or restored from, Version history.');
  assert(mainSource.includes('function scheduleEmergencyWorkspace(')&&mainSource.includes('now-emergencySaveStartedAt>=1000?0:180')&&mainSource.includes('scheduleEmergencyWorkspace();'),'Emergency recovery still serializes every open document on each keystroke.');
  assert(mainSource.includes('class="ac-dependent-options"')&&styleSource.includes('.ac-dependent-options'),'Document split dependencies are not visually grouped beneath their parent option.');
  assert(mainSource.includes('function showOptionStage(')&&!styleSource.includes('.ac-desc'),'Option descriptions must stay visible in every row, with the example beside them.');
  assert(styleSource.includes('width:168px')&&styleSource.includes('font:12px var(--font)'),'The main table menu is not compact or does not use Pretendard.');
  assert(styleSource.includes('.cp-save-row { margin-top:14px;'),'Saved palette colors are still crowded against the reset/save actions.');
  assert(styleSource.includes('color:var(--t1);font:11.5px var(--font)'),'Table submenu text does not follow the selected theme text color or use Pretendard.');
  assert(indexSource.includes('aria-label="글자색 초기화">초기화</button>')&&indexSource.includes('aria-label="배경색 초기화">초기화</button>'),'Color reset buttons do not use the concise visible label.');
  assert(styleSource.includes('#tbl-ctx.flip-submenus .tbl-ctx-submenu'),'Table submenus cannot flip away from the viewport edge.');
  assert(mainSource.includes("Math.max(8,Math.min(x,innerWidth-r.width-8))"),'The table context menu can still render outside the horizontal viewport.');
  assert(mainSource.includes('function closeCustomFormatSavedWindow()'),'Saved custom-format windows have no single close path.');
  assert(mainSource.includes('if(customFormatSavedWindow?.isConnected){event.preventDefault();event.stopPropagation();return}'),'An open saved custom-format window does not suppress single-click panel toggles.');
  assert(mainSource.includes('if(customFormatSavedWindow?.isConnected){closeCustomFormatSavedWindow();return}'),'Double-click does not close an open saved custom-format window.');
  assert(mainSource.includes('btn.ondblclick=event=>{event.preventDefault();event.stopPropagation();showRenameFileDialog(index)}'),'Sidebar files cannot be renamed by double-clicking their list row.');
  assert(mainSource.includes('function insertPreviewTableSpace(e)')&&mainSource.includes("e.inputType!=='insertText'||e.data!==' '")&&mainSource.includes("document.createTextNode(' ')")&&mainSource.includes('e.stopImmediatePropagation()'),'Preview table spaces can still be swallowed or create a second block.');
  assert(mainSource.includes("e.key==='Backspace'&&!e.defaultPrevented")&&mainSource.includes("!before.toString().replace(/[\\u200b\\u00a0\\s]/g,'')"),'Backspace at the start of a table cell can still split its text into two lines.');
  assert(mainSource.includes('function deleteTableCellBackwardWithoutBlock(e,range,cell)')&&mainSource.includes('if(backward)return deleteTableCellBackwardWithoutBlock(e,range,cell)'),'Backspace inside a one-line table cell can still invoke native block splitting.');
  assert(mainSource.includes("onPreviews('beforeinput',insertPreviewTableSpace)")&&mainSource.includes('const onPreviews='),'The secondary document pane does not share the table-space stability path.');
  assert(mainSource.includes("e.target.closest('#preview,#secondary-preview,#convert-preview')")&&mainSource.includes("ctxSecondary=!!target.closest?.('#secondary-preview')"),'Table context-menu actions are not routed through the secondary document pane.');
  assert(mainSource.includes("if(!e.shiftKey&&quote){")&&mainSource.includes('const blankQuoteLine=range.collapsed')&&mainSource.includes('outer.after(paragraph)')&&mainSource.includes("const br=document.createElement('br'),tail=document.createTextNode('\\u200b')"),'Quotes do not exit after a second Enter on an empty quote line.');
  assert(!mainSource.includes("label.textContent=uiLanguage==='en'?'Space preview':'공백 미리보기'")&&mainSource.includes("저장하지 않고 닫으면 변경 내용을 되돌릴 수 없습니다."),'Whitespace preview labels or awkward unsaved-close copy regressed.');
  assert(mainSource.includes("const spanCells=new Set(spans.map(span=>span.closest('td,th')).filter(Boolean))")&&mainSource.includes("if(fields.has('color'))span.setAttribute('data-zz-exact-color','1')"),'Cross-cell formatting can normalize the table DOM or lose exact colors.');
  assert(mainSource.includes('scheduleTableCellOverflow(table)')&&mainSource.includes('requestAnimationFrame(()=>{'),'Table resizing still performs overflow layout work on every pointer event.');
  assert(mainSource.includes("if(placement.c<targetColumn&&placement.c+placement.colSpan>targetColumn){cell.colSpan+=1"),'Adding a column inside a merged region can still split the merged cell.');
  assert(mainSource.includes('resolve({rows:boundedValue(columnInput),cols:boundedValue(rowInput)})'),'Cell split row/column controls do not follow the editor\'s displayed orientation.');
  assert(mainSource.includes("handle.contentEditable='false'")&&mainSource.includes("handle.setAttribute('aria-hidden','true')"),'Table resize handles can still inherit contenteditable and steal the caret at a table corner.');
  assert(mainSource.includes('firstResult=targets.find(cell=>cell.isConnected)')&&mainSource.includes('{preserveSelection:false,selectCell:()=>firstResult}')&&mainSource.includes('window.getSelection()?.removeAllRanges();state.savedPreviewRange=null;'),'Cell splitting can leave a stale range on a detached row and jump the caret to a table corner.');
  assert(mainSource.includes('function runTableTransaction(')&&mainSource.includes("console.error('Table transaction failed',error)")&&mainSource.includes('tableRollbackClone('),'Structural table edits do not share a rollback-safe transaction path.');
  assert(mainSource.includes('function assertValidTableMutation(')&&mainSource.includes('syncFromPreview({throwOnError:true})')&&mainSource.includes('els.editor.value=sourceBefore'),'A failed table serialization can leave Preview and Markdown in different states.');
  assert(!mainSource.includes("document.createComment('table-transaction')"),'An internal table transaction marker can leak into the document source.');
  assert(mainSource.includes("crypto.subtle.digest('SHA-256',buffer)")&&mainSource.includes('normalizedCustomFontFileName')&&mainSource.includes('skipped.push(fileName)'),'Uploaded fonts can still be registered more than once.');
  assert(!indexSource.includes('merge-checkbox-mark')&&styleSource.includes('.merge-include-names input { position:static;'),'The merge-title checkbox does not use the shared square checkbox control.');
  assert(!indexSource.includes('main.js?v=')&&!indexSource.includes('app.css?v='),'Entry assets still rely on a manually maintained cache version instead of Vite content hashes.');
  assert(mainSource.includes('setTimeout(()=>{documentFormatScrollLock=false;syncScrollLock=false},700)'),'A disappearing formatting panel can still leave editing or split scrolling locked.');
  assert(mainSource.includes("if((e.isComposing||e.defaultPrevented)&&!command)return"),'Recognized shortcuts can still be discarded wholesale by IME/default-prevented key events.');
  assert(/window\.addEventListener\('keydown',e=>\{\r?\n\s*const command=shortcutCommand\(e\)/.test(mainSource),'The central shortcut dispatcher can still be preempted by document-level capture handlers.');
  assert(!/document\.querySelector\('\.modal-backdrop(?:,|'\))/.test(mainSource),'A hidden persistent modal can still be mistaken for an open dialog and disable shortcuts/features.');
}

function auditEmbeddedObjectEditing(mainSource,styleSource){
  assert(mainSource.includes(".zz-sheet[data-embed-source],.zz-html-embed[data-embed-source],.zz-notebook[data-embed-source],.zz-doc-embed[data-embed-source]"),'Embedded HTML, notebooks, spreadsheets, and documents do not share object editing behavior.');
  assert(mainSource.includes("(e.key==='Delete'||e.key==='Backspace')&&clickMoveElement&&els.preview.contains(clickMoveElement)")&&mainSource.includes('deleteSelectedPreviewElement();'),'Backspace/Delete can leave an empty embedded-object frame behind.');
  assert(mainSource.includes('function uploadDocumentName(file)')&&mainSource.includes('function openDocumentWithName(name)')&&mainSource.includes('기존 문서는 덮어쓰지 않았습니다.'),'Opening a same-named document can still overwrite an existing open file.');
  assert(mainSource.includes('e.stopImmediatePropagation();')&&mainSource.includes('deleteSelectedPreviewElement();')&&mainSource.includes('removeHorizontalRule(selectedHorizontalRule)'),'Selected preview objects cannot be removed consistently with Delete or Backspace.');
  assert(mainSource.includes("block?.dataset.referenceSource"),'Reference blocks cannot preserve their source during copy and paste.');
  assert(mainSource.includes('class="zz-sheet" contenteditable="false"')&&mainSource.includes('class="zz-html-embed" contenteditable="false"'),'Read-only embedded objects can still be partially edited or leave an empty shell.');
  assert(styleSource.includes('.zz-html-frame')&&styleSource.includes('pointer-events:none'),'Read-only HTML iframe content still intercepts selection and context-menu input.');
  assert(mainSource.includes('function addObjectResizeHandle(block)')&&mainSource.includes('function updateEmbedSourceSize(block,width,height)')&&styleSource.includes('.object-resize-handle'),'HTML, sheet, and code objects do not have a persisted bottom-right resize handle.');
  assert(mainSource.includes("data.type!=='zz-html-size'")&&mainSource.includes("data-html-auto-height=\"0\"")&&mainSource.includes('scrolling="yes"')&&mainSource.includes('data:text/html;base64,'),'Sandboxed HTML does not keep a scrollable viewport or run in an isolated data document.');
  assert(mainSource.includes("data.type==='zz-html-object-key'")&&mainSource.includes("if(data.key==='delete')requestAnimationFrame")&&mainSource.includes('event.source!==frame.contentWindow'),'Keyboard input focused inside an HTML frame cannot securely select and delete the containing object.');
  assert(mainSource.includes("e.key.toLowerCase()==='a'")&&mainSource.includes("clickMoveElement.matches('.zz-sheet,.zz-html-embed,.zz-doc-embed,.code-block')"),'Ctrl+A followed by Delete can still select page text instead of the chosen embedded object.');
}

function auditResourceIntegrity(mainSource,indexSource,lockSource){
  const lock=JSON.parse(lockSource);
  const unhashed=Object.entries(lock.packages||{}).filter(([path,entry])=>path&&entry.resolved&&!entry.integrity);
  assert(!unhashed.length,`Downloaded packages without recorded integrity hashes: ${unhashed.map(([path])=>path).join(', ')}`);
  assert(indexSource.includes('http-equiv="Content-Security-Policy"'),'The application has no resource-loading Content Security Policy.');
  assert(!/<(?:script|link)\b[^>]*https?:\/\//i.test(indexSource),'Executable code or styles are still loaded directly from a remote CDN.');
  assert(!/(?:import\s*\(|\.src\s*=)[^\n]*(?:cdnjs|cdn\.jsdelivr|unpkg)/i.test(mainSource),'Runtime code can still execute an unverified remote module.');
  assert(mainSource.includes("import './vendor-runtime.js'"),'The verified local vendor runtime is not loaded.');
}

function auditCustomFormatBackup(mainSource,styleSource){
  assert(mainSource.includes("CUSTOM_FORMAT_BACKUP_EXTENSION='.zzstyles'")&&mainSource.includes('CUSTOM_FORMAT_BACKUP_MAX_BYTES=1024*1024'),'Custom style backups do not use the dedicated extension or enforce a safe file-size limit.');
  assert(mainSource.includes("value.kind!=='zz-custom-formats'")&&mainSource.includes('CUSTOM_FORMAT_FIELDS.includes(field)')&&mainSource.includes("/^#[0-9a-f]{6}$/i"),'Imported custom styles are not schema-checked or restricted to safe properties and colors.');
  assert(mainSource.includes("data-import-mode=\"append\"")&&mainSource.includes("data-import-mode=\"replace\"")&&mainSource.includes("showInsertDialog('현재 서식 목록 바꾸기'"),'Custom style import does not support safe append/replace choices with replacement confirmation.');
  assert(styleSource.includes('.settings-backup-file-actions')&&mainSource.includes('data-custom-format-export')&&mainSource.includes('data-custom-format-import'),'Custom style backup controls are missing from Settings.');
  assert(mainSource.includes("APP_SETTINGS_BACKUP_EXTENSION='.zzsettings'")&&mainSource.includes('safePortableSettings(value)')&&mainSource.includes('isPortableSettingKey(key)'),'Whole user-settings backups lack a dedicated extension or strict key/schema validation.');
  assert(mainSource.includes("showInsertDialog('현재 설정 덮어쓰기'")&&mainSource.includes('customFormatsMode=await chooseCustomFormatImportMode()')&&mainSource.includes("mergeImportedCustomFormats(importedFormats,loadCustomFormats())")&&mainSource.includes("showInsertDialog('불러오기 완료'")&&mainSource.includes("showInsertDialog('불러오기 실패'")&&styleSource.includes('.settings-backup-file-actions {'),'Settings replacement is not confirmed, custom styles are not safely merged, import results lack dialogs, or the backup UI regressed.');
  assert(mainSource.includes("if(!snapshot?.files?.length||state.files.length)return"),'An empty workspace can still offer a misleading zero-document recovery.');
  assert(mainSource.includes('pendingPreviewTypingFormats.has(command)')&&mainSource.includes("breakSpan.dataset.typingBreak='1'"),'Collapsed-caret formatting cannot be reliably canceled before typing.');
  assert(mainSource.includes('sidebarDraggedFile(sidebarDragItem)')&&mainSource.includes("event.currentTarget.classList.add('sidebar-file-insert-target')"),'Uploaded sidebar assets cannot be dragged into the current document.');
  assert(mainSource.includes('<p class="zz-embed-exit"><br></p>')&&styleSource.includes('.zz-embed-exit')&&mainSource.includes('insertMarkdownBlockAtContext(`<!-- zz:html'),'Embedded HTML does not render as a stable document block with an editable caret target.');
}

function auditContentSecurity(mainSource,indexSource){
  const csp=indexSource.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/i)?.[1]||'';
  assert(csp&&!/unsafe-eval/i.test(csp),'The Content Security Policy is missing or permits unsafe-eval.');
  assert(csp.includes("object-src 'none'")&&csp.includes("base-uri 'none'")&&csp.includes("form-action 'self'"),'The Content Security Policy is missing object, base, or form restrictions.');
  assert(mainSource.includes('function sanitizeDocumentHtml(value)')&&mainSource.includes('return sanitizeDocumentHtml(html);'),'Rendered Markdown does not pass through the shared HTML sanitizer.');
  assert(mainSource.includes("const UNSAFE_HTML_ELEMENTS='script,style,object,embed,base,meta,link,form'"),'Active raw-HTML elements are not centrally blocked.');
  assert(mainSource.includes("compact.startsWith('javascript:')")&&mainSource.includes("compact.startsWith('vbscript:')")&&mainSource.includes("compact.startsWith('file:')"),'Dangerous URL schemes are not rejected after control-character normalization.');
  assert(mainSource.includes("rel.add('noopener');rel.add('noreferrer')"),'New-window document links are missing opener isolation.');
  assert(mainSource.includes("frame.classList.contains('zz-html-frame')")&&mainSource.includes("frame.getAttribute('sandbox')==='allow-downloads allow-forms allow-modals allow-scripts'"),'Untrusted frames are not removed or embedded HTML is not sandboxed.');
  assert((mainSource.match(/return sanitizeDocumentHtml\((?:payload\.innerHTML|table\.outerHTML)\)/g)||[]).length===2,'Trusted-looking clipboard fragments can bypass the shared HTML sanitizer.');
  assert(mainSource.includes("holder.innerHTML=sanitizeDocumentHtml(String(html||''))"),'Pasted table HTML does not pass through the shared sanitizer.');
  assert(mainSource.includes("return /^(https?:|mailto:|tel:)$/.test(resolved.protocol)")&&!mainSource.includes("mailto:|tel:|file:"),'Preview navigation still permits local file URLs.');
}

function auditPreviewLocalization(mainSource){
  assert(mainSource.includes('function previewUiText(korean,english)'),'Generated Preview UI has no localization helper.');
  assert(mainSource.includes("previewUiText('문서를 찾을 수 없음','Document not found')"),'Missing embedded documents are not localized.');
  assert(mainSource.includes("previewUiText('동기화','Sync')"),'Sync block chrome is not localized.');
  assert(mainSource.includes("previewUiText('관련 항목','Related items')"),'Multi-view block tabs are not localized.');
  assert(mainSource.includes("if(uiLanguage!=='ko')return localized(fallback==='분할 문서'?'Split document':'No document')"),'Document pane fallbacks ignore the selected UI language.');
  assert(mainSource.includes('renderAll({forcePreview:true});'),'Switching languages does not rebuild language-aware dynamic controls.');
}

function auditThemePaletteAndTableMenu(mainSource,indexSource,styleSource){
  assert(mainSource.includes("$('theme-light').ondblclick")&&mainSource.includes("$('theme-dark').ondblclick")&&mainSource.includes('chooseBuiltinThemeAccent'),'Light and dark accent colors cannot be edited by double-clicking their theme buttons.');
  assert(!indexSource.includes('apply-custom-theme-color')&&!indexSource.includes('custom-theme-current'),'The custom theme palette still exposes the redundant Apply button or current-color chip.');
  assert(indexSource.includes('id="custom-theme-bg-chip"')&&indexSource.includes('id="custom-theme-text-chip"'),'The custom theme background/text previews are missing from their tabs.');
  assert(mainSource.includes('installColorCodeTooltips()')&&styleSource.includes('.color-code-tooltip'),'Color palette swatches do not share the color-code tooltip.');
  assert(mainSource.includes('const accent=effectiveText;'),'Custom themes do not use their applied text color as the accent.');
  assert(mainSource.includes('function scheduleCustomThemeReadability()')&&mainSource.includes('scheduleCustomThemeReadability();')&&mainSource.includes('flushCustomThemeReadability();'),'Custom-theme color changes do not refresh readability during live editing and after commit.');
  assert(mainSource.includes('const bareItemCount=core.match(/^(\\d+)개$/)'),'Split recovery metadata can leave the Korean item-count suffix visible in English mode.');
  assert(styleSource.includes('color:var(--t1);font-weight:750')&&!styleSource.includes('recovery-count) { color:#a7b09d'),'Recovery metadata still uses a hard-coded theme accent.');
  assert(mainSource.includes("inBold&&=style.fontWeight==='bold'||Number(style.fontWeight)>=600")&&!mainSource.includes("inBold&&=!!(element.closest('strong,b')"),'Preview formatting state still ignores nested reset styles.');
  assert(mainSource.includes('tailRange.setEndAfter(host)')&&!mainSource.includes('tailHost=tail.childNodes.length?host.cloneNode(false):null'),'Caret formatting exit can still recursively nest reset spans.');
  assert(mainSource.includes('previousCaretElement')&&mainSource.includes('next.setStart(breakSpan.firstChild,0);next.setEnd(breakSpan.firstChild,1)'),'Caret formatting exit misses a formatted run immediately before a boundary caret or leaves Chromium\'s pending typing style active.');
  assert(mainSource.includes("if(origin?.closest?.('[data-typing-break]'))return;"),'Inline-format inheritance can pull a deliberately unformatted caret back into the previous style.');
  assert(mainSource.includes("marker.removeAttribute('data-typing-break')")&&mainSource.includes("textNode.data.replace(/\\u200B/g,'')"),'The neutral typing run is removed before Chromium commits the first unformatted character.');
  assert(mainSource.includes("['insertText','insertReplacementText','insertCompositionText']")&&mainSource.includes('marker.textContent=event.data'),'The first character after a collapsed-caret format exit can still be routed back into Chromium\'s previous typing command.');
  assert(mainSource.includes("bold:element=>element.matches('strong,b')||element.style.fontWeight==='bold'")&&mainSource.includes("preserveWith(preserve.underline,'u'"),'Collapsed-caret toggles still confuse inherited formatting with its source or discard other active formats.');
  assert(mainSource.includes('async function insertTextAsset(file)')&&mainSource.includes('async function insertMarkdownAsset(file)')&&mainSource.includes('name="zz-html-mode" value="preview"')&&mainSource.includes('name="zz-html-mode" value="code"')&&!mainSource.includes('name="zz-html-mode" value="text"'),'Insert-file flow does not offer the intended purpose-based text, Markdown, and HTML choices.');
  assert(indexSource.includes('id="insert-file-input" accept=".md,.markdown,'),'Markdown files cannot be selected for insertion into the current document.');
  assert(indexSource.includes('id="open-document-input" accept=".md,.markdown,text/markdown"')&&mainSource.includes("openDocumentInput:$('open-document-input')")&&mainSource.includes('action:()=>els.openDocumentInput.click()'),'Document Open is not restricted to Markdown files with its own picker.');
  assert(mainSource.includes("import htmlFrameBridgeSource from './html-frame-bridge.js?raw'")&&mainSource.includes('documentNode.head.prepend(runtime,bridge,scrollbarStyle)'),'The HTML object keyboard bridge is not installed before uploaded page scripts.');
  assert(mainSource.includes("const editableExit=target.matches('.zz-html-embed,.zz-sheet,.zz-doc-embed')")&&styleSource.includes('scrollbar-gutter:stable'),'Embedded objects do not restore an editable caret or expose stable scrolling after deletion.');
  assert(styleSource.includes('.home-merge-workflow .home-merge-list { flex:1 1 0;grid-template-columns:minmax(0,1fr);min-height:240px;max-height:none;margin-bottom:4px;overflow:auto; }'),'Home merge list is not bounded with scrolling above its action buttons.');
  assert(mainSource.includes("const wholeTable=!!e.target.closest('.table-move-handle')")&&mainSource.includes('showMenu(e,e.target,{wholeTable})'),'The table move handle does not open a whole-table context menu.');
  assert(mainSource.includes("menu.innerHTML=wholeTable?")&&mainSource.includes('표 복사')&&mainSource.includes('표 형태 초기화'),'The whole-table context menu is missing table-scoped actions.');
}

function auditDocumentContinuity(mainSource,styleSource){
  assert(mainSource.includes('scheduleCustomFontIntegrityCheck(els.editor.value)')&&mainSource.includes('customFontMissingGlyphs(font,text)')&&mainSource.includes("showInfoNotice('폰트를 다시 업로드해 주세요'"),'Uploaded-font failures or missing glyphs are not checked after opening a document.');
  assert(!mainSource.includes('restoreSearchOrigin')&&!mainSource.includes('initialSearchView'),'Closing find/replace still restores the position from before the search.');
  assert(mainSource.includes('requestAnimationFrame(()=>{restore();requestAnimationFrame(restore)})'),'Per-document scroll state is not restored after layout settles.');
  assert(mainSource.includes('function pasteWholeTableAtPreview')&&mainSource.includes("const targetPreview=e.target.closest?.('#preview,#secondary-preview')"),'A copied table cannot be pasted into a different document Preview.');
  assert(styleSource.includes('#tbl-ctx .tbl-ctx-submenu button { min-height:28px;color:var(--t1)')&&!styleSource.includes('#tbl-ctx .tbl-ctx-submenu button { min-height:28px;color:#f5f5f5'),'Table menus still bypass the user-selected theme text color.');
}

function auditSingleClickColorReset(mainSource){
  assert(mainSource.includes("if(styleName==='color')removeNestedInlineStyle(outer,'color')"),'Font-color reset can still expose a nested color layer and require a second click.');
  assert(mainSource.includes("if(type==='text'&&pickedValue===''&&currentSelection?.rangeCount)")&&mainSource.includes("if(clearPreviewInlineStyle(currentRange,'color'))"),'Font-color reset does not prioritize the live Preview selection over stale formatting targets.');
}

function auditRecoveryAssets(mainSource){
  assert(mainSource.includes('function recoveryWorkspaceSnapshot(stored,emergency)'),'Recovery does not reconcile the emergency text journal with the durable workspace snapshot.');
  assert(mainSource.includes("assets:stored.assets?.length?stored.assets:(emergency.assets||[])")&&mainSource.includes('const snapshot=recoveryWorkspaceSnapshot(stored,emergency);'),'A newer emergency journal can still discard images saved in IndexedDB during workspace recovery.');
  assert(mainSource.includes("['session','versions','fonts','assets']")&&mainSource.includes("zzStorePut('assets','library',assets)")&&mainSource.includes('if(signature===lastWorkspaceAssetsSignature)return;'),'Unchanged image blobs are still cloned into IndexedDB on every text autosave.');
  assert(mainSource.includes('async function readDurableWorkspaceSnapshot()')&&mainSource.includes("if(snapshot.assets?.length)return snapshot; // v1 migration path"),'Separated recovery assets are not rehydrated or older embedded snapshots cannot migrate.');
}

function auditImageUploadScroll(mainSource){
  assert(mainSource.includes('const uploadScrollSnapshot=uploadingImages?captureFormatScrollSnapshot():null')&&mainSource.includes('deferPreview:state.mode===\'edit\'&&!activePreviewNeedsAssetRefresh'),'Image-only uploads can still skip their Preview refresh or rebuild it without preserving scroll.');
  assert((mainSource.match(/scheduleFormatScrollRestore\(uploadScrollSnapshot\)/g)||[]).length>=3,'An image insertion path can still jump the document to the top.');
}

function auditSaveMenuIcons(styleSource){
  assert(styleSource.includes('.tb-menu-row > button > svg { width:17px;height:17px;flex:0 0 17px;'),'ZIP save menu icons can render at their intrinsic oversized SVG dimensions.');
}

function auditColorPickerSelectionMemory(mainSource){
  assert(mainSource.includes('function explicitPreviewColor(element)')&&mainSource.includes('details.options.explicitColor.available'),'Selecting ordinary text can still replace the last-used text picker color with the inherited theme color.');
}

function auditVerticalTextSelection(mainSource,styleSource){
  assert(mainSource.includes("const VERTICAL_TEXT_HIGHLIGHT='zz-vertical-text-selection'")&&mainSource.includes('function verticalRangesInRect('),'Alt-drag vertical text selection is missing.');
  assert(mainSource.includes("const resizeHandle=blocked?.matches('.tbl-resize-handle,.tbl-row-resize-handle,.tbl-table-resize-handle')")&&mainSource.includes('blocked&&!resizeHandle'),'Compact table resize hit areas can still block Alt-drag text selection.');
  assert(/:selectedForm\?selectedForm\s*:null;/.test(mainSource)&&!mainSource.includes(':e.altKey?direct:null;')&&/if\(e\.altKey\)\{e\.preventDefault\(\);return\}\s*if\(e\.target\.closest\('\.zz-source-chip-editing'\)\)/.test(mainSource),'The legacy Alt-drag object-move or native dragstart path can still steal vertical text selection.');
  assert(mainSource.includes("event.clipboardData?.setData('text/plain',verticalTextClipboard.textLines.join('\\n'))")&&mainSource.includes("event.clipboardData?.setData('text/html'"),'Vertical selections cannot be copied with their line structure and inline formatting.');
  assert(mainSource.includes("document.addEventListener('cut'")&&mainSource.includes("document.addEventListener('paste'")&&mainSource.includes('replaceVerticalTextSelection('),'Vertical selections do not support the complete copy/cut/paste editing cycle.');
  assert(mainSource.includes("if(event.key==='Alt')verticalAltHeld=true")&&mainSource.includes('event.altKey||verticalAltHeld'),'Alt state is not retained reliably throughout a vertical drag.');
  const colorFunctionStart=mainSource.indexOf('function applyPickedColor');
  assert(mainSource.includes('if(validVerticalTextRanges().length){',colorFunctionStart)&&mainSource.indexOf('if(validVerticalTextRanges().length){',colorFunctionStart)<mainSource.indexOf('const snapTable=snapshotTableSelection()',colorFunctionStart),'Table snapshots can still intercept colors intended for an Alt-drag vertical selection.');
  assert(mainSource.includes('captureVerticalClipboard(')&&mainSource.includes('pasteVerticalClipboardAtCaret(selection,range,remembered)'),'Pasting a copied vertical selection cannot reconstruct its original rows.');
  assert(mainSource.includes('let verticalDragAbort=null')&&mainSource.includes('verticalDragAbort?.abort()')&&mainSource.includes("document.addEventListener('pointerup',finish,{capture:true,signal:dragAbort.signal})"),'Vertical drag listeners can remain stuck after the first gesture or miss a release outside Preview.');
  assert(mainSource.includes('function groupVerticalRangesByLine(')&&mainSource.includes('rows.map(row=>row.map(range=>rangeFragmentHtml(range)).join(\'\'))'),'Styled fragments on the same visual row can still be pasted as extra broken lines.');
  assert(mainSource.includes('function applyStylesToVerticalTextRanges(')&&mainSource.includes('const parts=ranges.flatMap(range=>previewRangeTextParts(range))')&&mainSource.includes('nextRanges.length?paintVerticalTextSelection(nextRanges):clearVerticalTextSelection()'),'Vertical formatting can still invalidate later rows or discard the selection after one use.');
  assert(mainSource.includes('function pasteVerticalClipboardAtCaret(')&&mainSource.includes('collapsedRangeAtTextOffset(block,column)')&&!mainSource.includes("if(index)fragment.appendChild(document.createElement('br'))"),'Vertical paste can still collapse multiple copied rows into one paragraph with BR elements.');
  assert(mainSource.includes("const inlineSelector='span,strong,b,em,i,u,s,strike,mark,code,a,small,sub,sup'")&&mainSource.includes('const wrapper=ancestor.cloneNode(false)'),'Vertical copy can still drop inline color, background, and emphasis ancestors around a selected text node.');
  assert(styleSource.includes('::highlight(zz-vertical-text-selection)'),'Vertical selection has no visible highlight style.');
}

function auditTableTemplateStudio(mainSource,indexSource,styleSource){
  const windowLayer=Number(styleSource.match(/\.table-template-studio \{ z-index:(\d+)/)?.[1]),pickerLayer=Number(styleSource.match(/\.cp-panel\.table-template-color-picker \{ z-index:(\d+)/)?.[1]);
  assert(pickerLayer>windowLayer,'The table colour panel opens behind the table window.');
  assert(mainSource.includes('if(tableTemplateColorTarget){colorDragState=null;return}')&&mainSource.includes('next.themeAware=false;'),'Table colours paint the document or fall back to the theme.');
  assert(indexSource.includes('id="table-template-toggle"'),'The table-template toolbar entry is missing.');
  assert(mainSource.includes('function showTableTemplateStudio()')&&mainSource.includes('function styleTableFromTemplate('),'The table-template studio or its formatter is missing.');
  assert(mainSource.includes("selectedPreviewTableForFormatting()")&&mainSource.includes("insertPreviewBlockBelow(table.outerHTML)"),'Table templates cannot distinguish whole-table application from new-table creation.');
  assert(mainSource.includes("TABLE_TEMPLATE_STORAGE_KEY='zz-table-templates-v1'")&&mainSource.includes('saveCustomTableTemplates('),'Custom table templates are not persisted.');
  assert(mainSource.includes('localStorage.setItem(TABLE_TEMPLATE_STORAGE_KEY,serialized)')&&mainSource.includes('표 서식 저장됨:'),'Custom table template saving is not verified or visibly confirmed.');
  assert(styleSource.includes('.preview th.table-cell-selected, .preview td.table-cell-selected')&&styleSource.includes('box-shadow:inset 0 0 0 3px var(--accent)!important;')&&!styleSource.includes('table-cell-range-active :is(.tbl-resize-handle,.tbl-row-resize-handle)::after'),'Single-cell selection still resembles whole-table selection.');
  assert(mainSource.includes('data-table-restore-defaults')&&mainSource.includes('TABLE_TEMPLATES.forEach(item=>hiddenIds.delete(item.id))'),'Removed built-in table styles cannot be restored.');
  assert(mainSource.includes('data-new-document-restore-defaults')&&mainSource.includes('NEW_DOCUMENT_TEMPLATES.forEach(template=>removedIds.delete(template.id))'),'Removed built-in document templates cannot be restored.');
  assert(mainSource.includes("grid.querySelector('.new-document-template.selected')?.classList.remove('selected');button.classList.add('selected');selected=next;updatePreview()"),'Selecting a new-document template still rebuilds every Markdown thumbnail and causes visible lag.');
  assert(mainSource.includes(":[...TABLE_TEMPLATES,...custom]")&&mainSource.includes("folderId=folder.dataset.folderId||''"),'Custom table styles are missing from All or saved formats cannot be dragged back to the root group.');
  assert(mainSource.includes(".table-template-color-button.active')")&&styleSource.includes('.cp-panel.table-template-color-picker .font-bg-opacity { display:none; }'),'Table-template color controls retain stale focus styling or offer an opacity that tables cannot keep.');
  assert(styleSource.includes('body.custom-theme .math-template-search::placeholder')&&styleSource.includes('body.custom-theme .custom-format-search input::placeholder')&&styleSource.includes('body.custom-theme .new-document-toolbar input::placeholder'),'Custom-theme search placeholders do not share the subdued themed treatment.');
  assert(mainSource.includes('TABLE_TEMPLATE_FOLDERS_KEY')&&mainSource.includes('NEW_DOCUMENT_TEMPLATE_FOLDERS_KEY')&&mainSource.includes('text/x-zz-table-template')&&mainSource.includes('text/x-zz-document-template'),'Document or table template folders lack persistent custom-item drag and drop support.');
  assert(mainSource.includes("folderId=folder.dataset.folderId||''")&&mainSource.includes("category.startsWith('folder:')?category.slice(7):''")&&styleSource.includes('.template-folder-add'),'Template folder creation or moving items back to Custom is incomplete.');
  assert(mainSource.includes('placeholder="폴더명 입력"')&&mainSource.includes("showTemplateMoveDialog('표 서식 이동'")&&mainSource.includes("showTemplateMoveDialog('문서 템플릿 이동'")&&mainSource.includes("setCompactTemplateDragImage(event,card,'.table-template-sample')")&&mainSource.includes("setCompactTemplateDragImage(event,card,'.new-document-template-thumb')"),'Template folder naming, move dialog, or compact drag previews are incomplete.');
  assert(mainSource.includes("wrap.querySelector('.table-template-head > [data-table-template-close]').before(tableRestoreButton)")&&mainSource.includes('tableTabs.insertBefore(tableFolderButton(folder),tableFolderAdd)')&&mainSource.includes('templateNav.insertBefore(documentFolderButton(folder),documentFolderAdd)'),'Folder-add controls do not remain after every user folder or the table restore action is mixed into the scrolling tabs.');
  assert(mainSource.includes("setData('text/x-zz-table-folder'")&&mainSource.includes("setData('text/x-zz-document-folder'")&&mainSource.includes('renameTableFolder')&&mainSource.includes('deleteTableFolder')&&mainSource.includes('renameDocumentFolder')&&mainSource.includes('deleteDocumentFolder'),'Template folders cannot be reordered, renamed, or deleted consistently.');
  assert(mainSource.includes('function setTemplateFolderDragImage(event,source)')&&mainSource.match(/setTemplateFolderDragImage\(event,button\)/g)?.length>=2&&styleSource.includes('.template-folder-drag-label'),'Template-folder dragging still uses the oversized native button ghost.');
  assert(mainSource.includes('function folderNameKey(value)')&&mainSource.includes('function folderNameExists(folders,name')&&mainSource.match(/folderNameExists\(store\.folders,name/g)?.length>=3&&mainSource.includes("reserved:['전체','테마 자동','커스텀']")&&mainSource.includes("reserved:['전체','빈 문서','기록·계획','학습','업무','커스텀']"),'Duplicate folder names can overwrite or bypass validation in a template area.');
  assert(mainSource.includes(".slice(0,200):[]")&&mainSource.includes("JSON.stringify(items.slice(0,200))"),'Template folders are still silently truncated at the old small limit.');
  assert(styleSource.includes('.new-document-body nav { display:flex;min-width:0;')&&styleSource.includes('.table-template-tabs { display:flex;min-width:0;max-width:100%;gap:5px;overflow-x:auto;overflow-y:hidden;')&&/\.custom-format-list \{[^}]*min-height:0;overflow:auto;/.test(styleSource)&&mainSource.includes('class="custom-format-folder-name" title='),'Folder collections can overflow their studios or long folder names are not truncated safely.');
  assert(mainSource.includes('function installScrollStepButtons(scroller')&&mainSource.includes('previous.hidden=next.hidden=true')&&mainSource.includes('availableWithoutControls=client+controlsSpace')&&mainSource.includes("installScrollStepButtons(tableTabs,'horizontal'")&&mainSource.includes("installScrollStepButtons(templateNav,'auto'")&&mainSource.includes("installScrollStepButtons(customFormatPanel.querySelector('.custom-format-list'),'vertical'")&&mainSource.includes("shell.classList.toggle('has-scroll-steps',overflow)")&&styleSource.includes('.scroll-step-scroller::-webkit-scrollbar { display:none'),'Folder scrolling did not switch from native bars to stable directional step buttons or still reserves control space without overflow.');
  assert(mainSource.includes("category==='custom'?custom:category.startsWith('folder:'")&&mainSource.includes("category==='custom'&&template.custom||category.startsWith('folder:'"),'Table styles and document templates must remain visible in Custom after being organized into folders.');
  assert(mainSource.includes('function codeStructureLooksValid(text,language)')&&mainSource.includes('code-syntax-invalid'),'Structurally invalid edited code can still retain syntax coloring.');
  assert(styleSource.includes('body.custom-theme .file-dialog-input::placeholder')&&styleSource.includes('body.custom-theme .table-template-custom-save input::placeholder'),'Custom-theme placeholder colors are missing from folder or table-style name inputs.');
  assert(mainSource.includes("pendingEditableCode={code,index:")&&mainSource.includes("codeLanguage(target)||pending?.language"),'Edited code blocks can lose syntax highlighting after Preview rerenders.');
  assert(styleSource.includes('.table-template-compact-options')&&styleSource.includes('#fmt-heading-combo { margin-right:1px; }')&&styleSource.includes('transform:translateY(1px)'),'Table settings or toolbar/code header alignment regressed.');
  assert(mainSource.includes('function tableTemplateFromExistingTable(table)')&&mainSource.includes("selectedId=existing?'__current__':'basic'")&&mainSource.includes('working=existing?tableTemplateFromExistingTable(existing)'),'Opening table styles does not populate the controls from the selected table.');
  assert(mainSource.includes('const rounded=value=>Math.round(Number(value)||0)')&&mainSource.includes("const sampled=cssColorSample(value);return sampled?(sampled.alpha===0?'transparent':sampled.hex):fallback")&&mainSource.includes("dominantColor(bodyCells,'color'")&&mainSource.includes("dominantColor(headerCells,'backgroundColor'"),'Existing table styles expose raw fractional layout values or fail to recover representative RGB colors.');
  assert(mainSource.includes('data-table-include-dimensions')&&mainSource.includes('applyDimensions:!existing||!!dimensionToggle?.checked')&&mainSource.includes('if(applyDimensions)resizeTemplateTable(selected,rows,cols)'),'Existing table row and column counts can change without the explicit dimensions option.');
  assert(mainSource.includes('includeDimensions,rows:Number(rowInput?.value)||4,cols:Number(colInput?.value)||4'),'Custom table styles do not save their optional row and column counts.');
  assert(mainSource.includes('switch-row"><span>행·열 수까지 맞추기</span>')&&mainSource.includes("help.className='theme-help table-template-help'")&&mainSource.includes('customSave.after(compactOptions);if(dimensions.childElementCount)compactOptions.after(dimensions)'),'The table-size option is unclear, lacks help, or remains below the row and column inputs.');
  assert(mainSource.includes('let lineBelowPending')&&/lineBelowPending[^]{0,1500}compositionend/.test(mainSource),'Alt+Enter is ignored while a Hangul syllable is still being composed.');
  assert(mainSource.includes("body.className='table-template-collapse-body table-template-fields'")&&mainSource.includes("tableControls.querySelectorAll('input[type=\"color\"][data-table-field]')"),'Collapsible table settings can lose their styled number and color controls.');
  assert(mainSource.includes("draftVisible=true;selectedTemplateIds.clear();selectedId='__draft__';")&&styleSource.includes('.table-template-folder-scroll { min-width:0;flex:0 0 auto;margin:0 18px 12px 0; }'),'The unsaved table-style preview appears before editing or edited settings still mutate a base template card.');
  assert(styleSource.includes(':is(.table-template-folder-scroll,.new-document-folder-scroll).has-scroll-steps[data-scroll-axis="horizontal"] > :is(.table-template-tabs,nav) { padding-inline:34px; }'),'Template folder navigation reserves arrow space even when it does not overflow or uses inconsistent spacing.');
  assert(mainSource.includes("if(draftVisible)detailTitle.textContent=event.currentTarget.value.trim()")&&!mainSource.includes("[data-table-custom-name]').addEventListener('input',renderGrid")&&styleSource.includes('min-height:38px;height:38px'),'Naming the draft still rerenders its table preview or the table-size option wastes vertical space.');
  assert(mainSource.includes('data-table-stage tabindex="0"')&&mainSource.includes("stage.replaceChildren(table)")&&styleSource.includes('.table-template-paper .table-template-draft-cell-selected'),'The table studio lost its large editable preview beside the settings panel.');
  assert(mainSource.includes("TABLE_TEMPLATE_GUIDE_WELCOME_KEY='zz-table-template-guide-welcome-v3'")&&mainSource.includes("data-table-template-guide")&&mainSource.includes("1. 모양 고르기")&&mainSource.includes('feature-guide-table-open-stage')&&mainSource.includes('feature-guide-table-select-scene')&&mainSource.includes('feature-guide-table-edit-scene')&&!mainSource.includes('feature-guide-table-save-scene')&&mainSource.includes("showFeatureGuide(wrap.querySelector('.table-template-gallery'),'tableTemplate'")&&mainSource.includes("showFeatureGuide(tableTemplateGuideButton,'tableTemplate'")&&styleSource.includes('@keyframes feature-guide-table-open-card')&&styleSource.includes('@keyframes feature-guide-table-select-pointer')&&styleSource.includes('@keyframes feature-guide-table-edit-pointer'),'The table-style tutorial is missing its clear animated edit workflow, includes an unwanted save example, or loses a guide entry point.');
  assert(mainSource.includes("target==='tableTemplate'")&&mainSource.includes('showTableTemplateStudio();return')&&mainSource.includes('class="guide-replay-secondary"')&&styleSource.includes('.guide-replay-secondary { margin-top:8px;padding-top:8px;border-top:'),'Settings cannot replay the table-style guide or its secondary guide group is not visually separated.');
  assert(mainSource.includes("if(featureGuidePopover?.dataset.guideKey==='tableTemplate')hideFeatureGuide(true);closeTemplateMenu()"),'The table-style tutorial can remain visible after its studio closes.');
  assert(mainSource.includes("studio.classList.add('table-template-guide-open');studio.insertBefore(popover,studio.firstElementChild)")&&styleSource.includes('.feature-guide-popover.table-template-guide-sidecar { position:static;z-index:auto;width:420px;max-height:none;')&&styleSource.includes('.table-template-studio.table-template-guide-open { grid-auto-flow:column;grid-template-columns:420px minmax(0,1180px);')&&styleSource.includes('@media(max-height:900px){.feature-guide-popover.table-template-guide-sidecar{max-height:calc(100dvh - 20px);overflow:auto}'),'The table-style tutorial is not arranged beside the studio at a scrollbar-free desktop size or lacks a short-screen fallback.');
  assert(mainSource.includes("['customFormat','tableTemplate'].includes(key)")&&mainSource.includes('data-feature-guide-dismiss')&&mainSource.match(/localStorage\.removeItem\(CUSTOM_FORMAT_GUIDE_WELCOME_KEY\)/g)?.length>=2&&mainSource.match(/localStorage\.removeItem\(TABLE_TEMPLATE_GUIDE_WELCOME_KEY\)/g)?.length>=2&&styleSource.includes('.feature-guide-dismiss { display:flex;justify-content:flex-end;'),'The custom-format or table-style guide is missing its bottom-right do-not-show-again option or loses it outside the guide close button.');
  assert(mainSource.includes("tableControls.appendChild(clearSelectedCellStyleRow)")&&styleSource.includes('.table-template-clear-cell-style-row { display:flex;justify-content:flex-end;')&&styleSource.includes('.table-template-option.table-template-draft { border-style:solid; }'),'The clear-cell action is not at the bottom-right of settings or the draft preview still uses a dashed accent border.');
  assert(mainSource.includes("confirmUnsaved('switch')")&&mainSource.includes('다른 템플릿으로 이동할까요?'),'Unsaved table-style changes can still be lost when switching templates.');
  assert(mainSource.includes("event.key!=='Escape'||event.__zzFeatureGuideClosed")&&mainSource.includes("document.addEventListener('keydown',onKey);document.body.appendChild(wrap);renderFields();renderGrid()")&&mainSource.includes("event.key==='Escape'&&!event.__zzFeatureGuideClosed")&&mainSource.includes('event.__zzFeatureGuideClosed=true'),'New-table and new-document studios cannot both be dismissed with Escape without respecting an open guide.');
  assert(mainSource.includes('function tableCellStylesFromExisting(table)')&&mainSource.includes('cellStyleOptions:{alignment:false,textColor:false,backgroundColor:false,border:false}')&&mainSource.includes('data-table-cell-style="alignment"')&&mainSource.includes('data-table-cell-style="textColor"')&&mainSource.includes('data-table-cell-style="backgroundColor"')&&mainSource.includes('data-table-cell-style="border"'),'Table styles cannot independently store alignment, text color, background color, and borders.');
  assert(mainSource.includes("next.lines=none?'none'")&&mainSource.includes("template.lines==='none'?'0'"),'A zero table border width does not remove the table lines.');
  assert(mainSource.includes('input,textarea,select,[contenteditable="true"],.modal-backdrop')&&mainSource.includes('deleteSelectedTable()'),'Typing or deleting inside a table-style name field can still delete the selected document table.');
  assert(mainSource.includes('if(options.alignment&&saved.textAlign)')&&mainSource.includes('if(options.textColor&&saved.color)')&&mainSource.includes('if(options.backgroundColor&&saved.backgroundColor)'),'Saved per-cell formatting does not override the table defaults property by property.');
  assert(mainSource.includes('const selectedTemplateIds=new Set(')&&mainSource.includes('event.shiftKey&&selectionAnchorId')&&mainSource.includes('event.ctrlKey||event.metaKey'),'Table style cards do not support Ctrl additive selection and Shift range selection.');
  assert(mainSource.includes("event.key.toLowerCase()==='d'")&&mainSource.includes('duplicateSelectedTemplates()')&&mainSource.includes("event.key==='Delete'")&&mainSource.includes('deleteSelectedTemplates()'),'Selected table styles cannot be duplicated or deleted with keyboard shortcuts.');
  assert(mainSource.indexOf('if(cellAnchor?.table?.isConnected&&cellFocus?.table===cellAnchor.table)')<mainSource.indexOf('}else if(caretCell){'),'Repeated Ctrl+Shift+Arrow table selection can restart from the native caret instead of extending the existing range.');
  assert(mainSource.includes("submenu('위치 바꾸기'")&&mainSource.includes('function openTablePositionBar(')&&mainSource.includes('function moveTableBand(mode)')&&mainSource.includes("const tableMoveCommand=[['tableMoveLeft','left']")&&mainSource.includes('shortcutMatches(e,id)')&&styleSource.includes('.table-position-bar { position:fixed;'),'Table rows and columns cannot be repositioned from the context menu, floating controls, and configurable keyboard shortcuts.');
  assert(mainSource.includes('function moveCaretToAdjacentTableRow(key)')&&mainSource.includes("['ArrowUp','ArrowDown'].includes(e.key)&&moveCaretToAdjacentTableRow(e.key)")&&mainSource.includes('Math.min(textOffset,targetTextLength)'),'Plain vertical arrow keys do not move between table cells in the same logical column with a clamped text caret.');
  assert(mainSource.includes('range?.collapsed&&els.preview.contains(range.commonAncestorContainer)&&cellAnchor&&!cellDragging')&&mainSource.includes('hideTablePositionBar();clearCellSelection();return;'),'Table cell range selection does not clear when editing resumes or Escape is pressed.');
  assert(mainSource.includes('cellSelectionSet=new Set()')&&mainSource.includes('function setCellSelection(anchor,focus=anchor,{additive=false,toggle=false,base=null}={})')&&mainSource.includes('setCellSelection(cell,cell,{additive:sameTable,toggle:true,base:cellDragBase})'), 'Ctrl table-cell selection cannot add, remove, or drag multiple independent cells.');
  assert(mainSource.includes('function moveSelectedArea(mode)')&&mainSource.includes('data-op="position-area"')&&mainSource.includes("new Set(shape).size>1")&&mainSource.includes("tablePositionState={axis:'area',table")&&mainSource.includes('moveSelectedAreaWithContext(direction)'),'Selected table cell areas cannot be repositioned safely by one-step controls and shortcuts with merged-cell shape validation.');
  assert(mainSource.includes('function selectionIsRectangular(')&&mainSource.includes("showInfoNotice('선택 영역 이동','연속된 사각형 영역만 이동할 수 있습니다.')"),'Non-rectangular table selections are not blocked from rectangular-only movement.');
  assert(mainSource.includes("cellSelectionSet.has(cell)?cell?.innerText.trim()||'':''")&&mainSource.includes('selectionIsRectangular(current)&&current.c0===0')&&mainSource.includes('targetPlacement?.c??bounds.c0'),'Disjoint selection copying, band detection, or merged-area selection restoration can include or target the wrong cells.');
  assert(mainSource.includes('paintedCellSelection=new Set()')&&mainSource.includes("['width','min-width','max-width','height','min-height','max-height']")&&mainSource.includes("if(!selectionIsRectangular(bounds)){showInfoNotice('선택 영역 이동'"),'Large table selection painting, cell geometry preservation, or non-rectangular move affordances are not stabilized.');
  assert(mainSource.indexOf("(e.ctrlKey||e.metaKey)&&e.shiftKey&&['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)")<mainSource.indexOf("e.target.closest?.('input,textarea,select,[contenteditable=\"true\"],.modal-backdrop')"),'Table Ctrl+Shift+Arrow selection is blocked by the contenteditable guard.');
  assert(styleSource.includes('body.dark:not(.custom-theme) .custom-format-action-row button')&&styleSource.includes('body.custom-theme .custom-format-action-row button { color:var(--t1); }'),'Custom format action labels ignore the custom theme text color.');
  assert(mainSource.includes('function scheduleMathDomRepair(root=els.preview)')&&mainSource.includes('scheduleMathDomRepair(els.preview)'),'Live preview edits can leave KaTeX subscript/superscript DOM corrupted after synchronization.');
  assert(styleSource.includes('.table-template-studio')&&styleSource.includes('.table-template-grid'),'The table-template studio has no responsive layout.');
}

function auditWholeAppState(mainSource){
  assert(mainSource.includes("document.body.classList.toggle('dark',theme==='dark')")&&mainSource.indexOf("document.body.classList.toggle('dark',theme==='dark')")<mainSource.indexOf('if(theme===\'custom\')applyCustomThemeVars()'),'Custom themes can still inherit stale built-in dark-theme state.');
  assert(mainSource.includes("button.setAttribute('aria-pressed',String(active))")&&mainSource.includes("b.setAttribute('aria-pressed',String(active))"),'Theme and main-mode navigation do not expose their active state to assistive technology.');
  assert(mainSource.includes('function updateDocumentActionAvailability()')&&mainSource.includes("'edit-close-doc','save-toggle'")&&mainSource.includes("const versionControl=$('edit-version-history')")&&mainSource.includes("#primary-document-pane [data-pane-close=\"primary\"]"),'Close/save controls or the empty-workspace version-history action have the wrong availability.');
  assert((mainSource.match(/updateDocumentActionAvailability\(\)/g)||[]).length>=4,'Document action availability is not refreshed across render, mode, and close transitions.');
  assert(mainSource.includes("$('format-tools')?.addEventListener('click',ensureEditableDocument,true)")&&mainSource.includes("$('format-tools')?.addEventListener('input',ensureEditableDocument,true)")&&mainSource.includes('function ensureEditableDocument()')&&mainSource.includes('loadPrimaryHistoryState(item);'),'Formatting or insertion from an empty workspace does not create a fully initialized draft first.');
  assert(mainSource.includes("if(state.mode!=='edit')setMode('edit');ensureEditableDocument();rememberPreviewRange();toggleCustomFormatPanel(true)")&&mainSource.indexOf('ensureEditableDocument();',mainSource.indexOf('if(customFormatPreset){'))>=0&&mainSource.indexOf('ensureEditableDocument();',mainSource.indexOf('if(customFormatPreset){'))<mainSource.indexOf('applyCustomFormatPreset(customFormatPreset'),'Custom-format keyboard shortcuts can bypass empty-workspace draft creation.');
  assert(mainSource.includes("shell.classList.contains('new-document-folder-scroll'))return'horizontal'")&&mainSource.includes("installScrollStepButtons(templateNav,'auto','new-document-folder-scroll')"),'New-document folders do not keep the same stable horizontal navigation as table templates.');
  assert(mainSource.includes("!shell.classList.contains('new-document-folder-scroll')")&&styleSource.includes('.new-document-folder-scroll { position:relative;display:block!important;')&&styleSource.includes(':is(.table-template-folder-scroll,.new-document-folder-scroll)[data-scroll-axis="horizontal"] > .scroll-step-button { position:absolute;'),'Document and table-template scroll controls do not share the same stable layout and appearance.');
  assert(mainSource.includes("{id:'lineBelow',name:'아래에 새 줄'")&&mainSource.includes("command==='lineBelow'){insertLineBelow(e);return}")&&mainSource.includes("(?:[^\\s+]{1,20}|\\+)$/.test(value)"),'The new-line-below shortcut is missing, or keys such as Enter are forgotten after a reload.');
  assert(mainSource.includes('function placeFormControl(control,context)')&&mainSource.includes("context={kind:'editor',start:els.editor.selectionEnd,end:els.editor.selectionEnd,text:''}"),'Inserting a second form control can replace the first one again.');
  assert((mainSource.match(/raiseDialogAboveOthers\(wrap\);/g)||[]).length===3,'A question asked inside a large window can open behind it.');
  assert(mainSource.includes("{id:'table',name:'표 편집'")&&mainSource.includes("{id:'tableMoveLeft'")&&mainSource.includes("{id:'tableSelectDown'")&&mainSource.includes("shortcutMatches(e,id)"),'Table movement and range-selection shortcuts are not configurable from shortcut settings.');
  assert(mainSource.includes('function syncTemplateFolderDivider(container)')&&(mainSource.match(/syncTemplateFolderDivider\(/g)||[]).length>=7&&styleSource.includes('.template-folder-divider { align-self:center;flex:0 0 1px;width:1px;'),'Built-in Custom tabs and user-created template folders are not separated by a persistent shared divider.');
  assert(styleSource.includes('.new-document-folder-scroll { position:relative;display:block!important;grid-area:1/2;')&&styleSource.includes('.new-document-body > aside { display:flex;grid-area:3/1/4/3;')&&styleSource.includes('.new-document-body > main { grid-area:2/1/3/-1;min-width:0;overflow:auto;')&&styleSource.includes('.table-template-gallery { display:flex;min-width:0;min-height:0;overflow:hidden;padding:12px 0 18px 18px;')&&styleSource.includes('.table-template-folder-scroll { min-width:0;flex:0 0 auto;margin:0 18px 12px 0;')&&styleSource.includes('grid-auto-rows:max-content;gap:12px;align-content:start;padding-right:18px;')&&styleSource.includes('overflow-x:hidden;overflow-y:auto;overscroll-behavior:contain;'),'Document and table folder navigation no longer share separated arrow and scrollbar lanes, or table cards can shrink.');
  assert(mainSource.includes('corner.style.right=`${hostRect.right-tableRect.right}px`')&&styleSource.includes('.tbl-table-resize-handle { position: absolute; right: 0; bottom: 0;'),'The whole-table resize control can protrude beyond the table boundary.');
}

async function packageText(zip,pattern){
  const entries=Object.keys(zip.files).filter(name=>pattern.test(name));
  const contents=await Promise.all(entries.map(name=>zip.file(name).async('string')));
  return contents.join('\n');
}

async function auditOfficeExports(){
  const rows=Array.from({length:80},(_,index)=>`<tr><td>${index+1}</td><td>한글 안정성 점검 ${index+1}</td><td>English export ${index+1}</td></tr>`).join('');
  const html=`<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>내보내기 점검</title></head><body><h1>문서 저장 QA</h1><p><b>한국어</b>와 English, <span style="color:#1f6feb">색상 서식</span>을 보존합니다.</p><table><thead><tr><th>번호</th><th>한글</th><th>English</th></tr></thead><tbody>${rows}</tbody></table></body></html>`;

  const docx=await createDocxBlob(html);
  const docxZip=await JSZip.loadAsync(await docx.arrayBuffer());
  assert(docx.size>1000,'DOCX output is unexpectedly small.');
  assert(docxZip.file('[Content_Types].xml'),'DOCX content types are missing.');
  assert(docxZip.file('word/document.xml'),'DOCX document.xml is missing.');
  const docxText=await packageText(docxZip,/\.(?:xml|mht|html?)$/i);
  assert(docxText.includes('한글 안정성 점검 80'),'DOCX lost Korean table content.');
  assert(docxText.includes('English export 80'),'DOCX lost English table content.');

  const hwpx=await createHwpxBlob(html,{title:'내보내기 점검'});
  const hwpxZip=await JSZip.loadAsync(await hwpx.arrayBuffer());
  assert(hwpx.size>1000,'HWPX output is unexpectedly small.');
  assert(hwpxZip.file('mimetype'),'HWPX mimetype is missing.');
  assert(hwpxZip.file('Contents/header.xml'),'HWPX header.xml is missing.');
  assert(hwpxZip.file('Contents/section0.xml'),'HWPX section0.xml is missing.');
  const mime=await hwpxZip.file('mimetype').async('string');
  assert(mime.trim()==='application/hwp+zip','HWPX uses an invalid MIME marker.');
  const hwpxText=await packageText(hwpxZip,/\.(?:xml|txt)$/i);
  assert(hwpxText.includes('한글 안정성 점검 80'),'HWPX lost Korean table content.');
  assert(hwpxText.includes('English export 80'),'HWPX lost English table content.');

  return {docxBytes:docx.size,hwpxBytes:hwpx.size};
}

const [mainSource,indexSource,styleSource,lockSource]=await Promise.all([
  fs.readFile(new URL('../src/main.js',import.meta.url),'utf8'),
  fs.readFile(new URL('../index.html',import.meta.url),'utf8'),
  fs.readFile(new URL('../src/styles/app.css',import.meta.url),'utf8'),
  fs.readFile(new URL('../package-lock.json',import.meta.url),'utf8')
]);

await auditTranslations(mainSource,indexSource);
auditRuntimeTranslations(mainSource);
await auditLocales(mainSource,indexSource);
assert(mainSource.includes("node.style.removeProperty('position')"),'Document styles must lose only a fixed position, not the whole style.');
assert(mainSource.includes('function replaceSelectionWithBlock(')&&mainSource.includes('if(inserted===sourceBefore||'),'Inserted files must not split a line, and a cancelled insertion must not edit the document.');
assert(styleSource.includes('.preview :is(.modal-backdrop,'),'Document HTML can imitate or cover the application interface.');
assert(mainSource.includes('const written=previewSource(els.preview,els.editor.value);')&&(mainSource.match(/els\.preview\.addEventListener\('(?!scroll|load)/g)||[]).length===0&&!mainSource.includes('previewSource(els.secondaryPreview'),'Editing in a preview must keep the Markdown source of everything that was not edited.');
assert(mainSource.includes('writeContainerSources(preview,clone);')&&mainSource.includes('diagram.dataset.mermaidSource=diagram.textContent;')&&mainSource.includes("block.dataset.guessedLanguage=''"),'Text typed in callouts, diagram code and unlabelled code must survive a preview edit.');
assert(mainSource.includes('function updateGlassUnder(')&&styleSource.includes('.main.glass-under > .workspace::before')&&(mainSource.match(/glassUnder/g)||[]).length>10,'In glass mode the document must scroll beneath the bars, with scroll sync and line numbers taking that into account.');
assert(mainSource.includes("columns:Number(file?.pageColumns)||1,margin")&&!mainSource.includes('documentPageColumns'),'A document without its own page settings must start with one column, not a leftover shared choice.');
assert(['document-page-view','document-page-guides','page-break-hover'].every(name=>mainSource.includes(`savedOption('md-option-${name}',false)`)&&mainSource.includes(`localStorage.setItem('md-option-${name}'`)),'Page view, dividing into pages and the page break button must be kept when the app is opened again.');
assert((mainSource.match(/withPageSyntax\(/g)||[]).length===8&&mainSource.includes('=takePageSyntax(await readText(f));'),'Every MD save must keep the page settings, and opening the file must take them out of the text.');
assert(mainSource.includes('text=text.replace(PAGE_BREAK_LINE,(line,fence)=>{')&&(mainSource.match(/pageBreakSourceLines\(text\)\[/g)||[]).length===2,'A *** line inside a code block must stay code and must not count as a page break.');
assert(styleSource.includes(':where(body.custom-theme) :where(input,textarea)::placeholder')&&!/body\.dark \.(?:brand:hover|file-item\.active) \{ color: #fff/.test(styleSource),'A custom theme must not fall back to grey placeholders or fixed white text.');
assert(mainSource.includes('buildScreenPrintPages(live,scale,shouldCancel)')&&!/print-scale-input'\)\.closest/.test(mainSource),'The PDF scale must stay available and apply to paged documents.');
assert(/class="page-break-mode" role="status">[\s\S]{0,420}<button type="button">종료/.test(mainSource)&&mainSource.includes("onclick=()=>setPageBreakMode(false)"),'The page break mode must be visible and end from its own notice.');
auditSaveMenu(mainSource,indexSource);
auditFormattingStability(mainSource,indexSource,styleSource);
auditDomContracts(mainSource,indexSource);
auditPerformanceGuards(mainSource);
auditLifecycleStability(mainSource);
auditEmbeddedObjectEditing(mainSource,styleSource);
auditResourceIntegrity(mainSource,indexSource,lockSource);
auditCustomFormatBackup(mainSource,styleSource);
auditContentSecurity(mainSource,indexSource);
auditPreviewLocalization(mainSource);
auditThemePaletteAndTableMenu(mainSource,indexSource,styleSource);
auditDocumentContinuity(mainSource,styleSource);
auditSingleClickColorReset(mainSource);
auditRecoveryAssets(mainSource);
auditImageUploadScroll(mainSource);
auditSaveMenuIcons(styleSource);
auditColorPickerSelectionMemory(mainSource);
auditVerticalTextSelection(mainSource,styleSource);
auditTableTemplateStudio(mainSource,indexSource,styleSource);
auditWholeAppState(mainSource);
const sizes=await auditOfficeExports();
console.log(`QA passed · translations/menu/DOM/formatting/performance/lifecycle · DOCX ${sizes.docxBytes.toLocaleString()} bytes · HWPX ${sizes.hwpxBytes.toLocaleString()} bytes`);
