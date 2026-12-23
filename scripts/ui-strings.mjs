// Collects every English interface string from the source. English is the pivot
// language: each file in src/locales maps these strings to one other language.
// Values that are filled in at runtime become {0}, {1}… in reading order, and an
// English plural ending that depends on a count becomes (s).
import {parseAst} from 'vite';

const LANGUAGE_TEST=/uiLanguage[!=]==?'(?:en|ko)'|\benglish\b|\bisEnglish\b/;

// Sentences assembled from separately translated words.
const ASSEMBLED=['Maximize left document','Maximize right document','Return to split view left document','Return to split view right document',
  'Color palette · Double-click on PC to open saved text colors','Color palette · Double-click on PC to open saved background colors'];

// Names, code samples and symbols that read the same in every language.
const NEUTRAL=/^(?:English|Alex|Jamie|Markdown|OK|Jupyter Notebook|Layout\.png|!\[\[.*\]\]|#(?:idea|project|todo)|```js|`code`|const n = 1;|profile · .*|Default \(|\{0\} copy\{1\})$/;

export function interfaceStrings(mainSource,indexSource){
  const ast=parseAst(mainSource),strings=new Set();
  const text=node=>mainSource.slice(node.start,node.end);
  const dictionaryStart=mainSource.indexOf('const EN_TEXT={'),dictionaryEnd=mainSource.indexOf('\n};',dictionaryStart);
  const outside=(mainSource.slice(0,dictionaryStart)+mainSource.slice(dictionaryEnd)+indexSource).replace(/\\u([0-9a-f]{4})/gi,(_,code)=>String.fromCharCode(parseInt(code,16)));
  const decode=value=>value.replaceAll('&gt;','>').replaceAll('&lt;','<').replaceAll('&quot;','"').replace(/&#10;/g,'\n').replaceAll('&amp;','&');
  const number=value=>{let next=0;return value.replace(/\u0001/g,()=>`{${next++}}`)};
  const add=value=>{
    const parts=/<\/?[a-z][^>]*>/i.test(value)
      ?[...value.matchAll(/(?:title|aria-label|placeholder|data-tooltip)="([^"]*)"/g)].map(match=>match[1]).concat(value.split(/<\/?[a-z][^>]*>/i))
      :[value];
    parts.forEach(part=>{
      const clean=decode(part).trim();
      if(/\p{L}{2}/u.test(clean.replace(/\u0001/g,''))&&!/[가-힣]/.test(clean))strings.add(number(clean));
    });
  };
  // Every text an expression can produce, so both "1 page" and "2 pages" are listed.
  const variants=node=>{
    if(!node)return[''];
    if(node.type==='Literal')return[typeof node.value==='string'?node.value:'\u0001'];
    if(node.type==='ConditionalExpression'&&node.consequent.value===''&&node.alternate.value==='s')return['(s)'];
    if(node.type==='ConditionalExpression')return[...variants(node.consequent),...variants(node.alternate)];
    if(node.type==='LogicalExpression'&&node.operator==='||')return[...variants(node.left),...variants(node.right)];
    if(node.type==='CallExpression'&&node.callee.name==='enCount'){const noun=node.arguments[1].value;return[`\u0001 ${noun}(s)`]}
    if(node.type==='CallExpression'&&node.callee.name==='localized')return variants(node.arguments[0]);
    if(node.type==='BinaryExpression'&&node.operator==='+'&&!/^\d+$/.test(node.right.raw||'')){const right=variants(node.right);return variants(node.left).flatMap(a=>right.map(b=>a+b))}
    if(node.type==='TemplateLiteral')return node.quasis.reduce((all,quasi,index)=>{
      const next=all.map(value=>value+quasi.value.cooked);
      return node.expressions[index]?next.flatMap(value=>variants(node.expressions[index]).map(item=>value+item)):next;
    },['']);
    return['\u0001'];
  };
  const collect=node=>{
    if(node.type==='ObjectExpression')node.properties.forEach(property=>collect(property.value));
    else if(node.type==='ArrayExpression')node.elements.forEach(collect);
    else if(node.type==='ArrowFunctionExpression')collect(node.body);
    else variants(node).forEach(add);
  };
  const visit=node=>{
    if(!node||typeof node!=='object')return;
    if(Array.isArray(node)){node.forEach(visit);return}
    if(!node.type)return;
    if(node.type==='VariableDeclarator'&&node.id.name==='EN_TEXT'){
      node.init.properties.forEach(property=>{
        const korean=String(property.key.value??property.key.name);
        const used=outside.includes(korean)||outside.includes(korean.replaceAll('\n','\\n'))||outside.includes(korean.replaceAll('\n','&#10;'))||outside.includes(korean.replaceAll('<','&lt;').replaceAll('>','&gt;'));
        if(used)add(property.value.value);
      });return;
    }
    if(node.type==='VariableDeclarator'&&/^(?:EN_PATTERNS|MATH_TEMPLATE_LABELS_EN|insertExamplePreviewExamplesEn)$/.test(node.id.name||'')){
      if(node.id.name==='EN_PATTERNS')node.init.elements.forEach(rule=>{const body=rule.elements[1].body;collect(body.type==='MemberExpression'?body.object:body)});
      else collect(node.init);
      return;
    }
    if(node.type==='VariableDeclarator'&&/^english[A-Z]/.test(node.id.name||'')){collect(node.init);return}
    if(node.type==='FunctionDeclaration'&&node.id.name==='englishUiText'){
      (function inside(item){
        if(!item||typeof item!=='object')return;
        if(Array.isArray(item)){item.forEach(inside);return}
        if(item.type==='AssignmentExpression'&&item.left.name==='translated'){collect(item.right);return}
        if(item.type)Object.values(item).forEach(inside);
      })(node.body);return;
    }
    if(node.type==='Property'&&/En$/.test(node.key.name||'')&&node.value.type==='Literal')collect(node.value);
    if(node.type==='CallExpression'&&['previewUiText','label'].includes(node.callee.name)&&node.arguments[1])collect(node.arguments[1]);
    if(node.type==='CallExpression'&&node.callee.name==='localized')collect(node.arguments[0]);
    if(node.type==='ConditionalExpression'&&LANGUAGE_TEST.test(text(node.test))&&/[가-힣]|\\u[a-d]/i.test(text(node.alternate)))collect(node.consequent);
    Object.keys(node).forEach(key=>{if(key!=='type')visit(node[key])});
  };
  visit(ast);
  strings.delete('{0} {1} document');
  ASSEMBLED.forEach(value=>strings.add(value));
  return[...strings].filter(value=>!NEUTRAL.test(value)).sort();
}
