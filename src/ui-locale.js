// Interface languages other than Korean and English. The app writes its copy in
// Korean and English; a dictionary in ./locales maps the English copy onward.
// Only the dictionary of the chosen language is downloaded.
const dictionaries=import.meta.glob('./locales/*.json',{import:'default'});

export const OTHER_LANGUAGES=[
  {code:'ja',name:'日本語',regions:['JP']},
  {code:'zh-CN',name:'简体中文',regions:['CN','SG','MY']},
  {code:'zh-TW',name:'繁體中文',regions:['TW','HK','MO']},
  {code:'es',name:'Español',regions:['ES','MX','AR','CO','CL','PE','VE','EC','GT','CU','BO','DO','HN','PY','SV','NI','CR','PA','UY','PR','US']},
  {code:'fr',name:'Français',regions:['FR','CA','BE','CH','LU','MC','SN','CI','CM','CD','MA','DZ','TN']},
  {code:'de',name:'Deutsch',regions:['DE','AT','CH','LI','LU']},
  {code:'pt-BR',name:'Português (Brasil)',regions:['BR','PT','AO','MZ']},
  {code:'vi',name:'Tiếng Việt',regions:['VN']},
  {code:'id',name:'Bahasa Indonesia',regions:['ID']},
  {code:'tr',name:'Türkçe',regions:['TR','CY']},
  {code:'it',name:'Italiano',regions:['IT','SM','VA','CH']}
];
// "Simplified Chinese" rather than "Chinese (China)".
export function languageName(code,locale){
  return new Intl.DisplayNames([locale],{type:'language'}).of({'zh-CN':'zh-Hans','zh-TW':'zh-Hant'}[code]||code);
}
const SUPPORTED=['ko','en',...OTHER_LANGUAGES.map(language=>language.code)];

export function supportedLanguage(tag){
  const value=String(tag||'').toLowerCase();
  if(/^zh\b/.test(value))return /hant|-(?:tw|hk|mo)\b/.test(value)?'zh-TW':'zh-CN';
  return SUPPORTED.find(code=>code.toLowerCase()===value)||SUPPORTED.find(code=>code.split('-')[0]===value.split('-')[0])||'';
}
// First visit: follow the browser's own language list, then fall back to English.
export function browserLanguage(tags=navigator.languages||[navigator.language]){
  for(const tag of tags){const code=supportedLanguage(tag);if(code)return code}
  return'en';
}

let active=null;
const escapePattern=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
// In these the inserted value is interface text itself (a button, a setting, an
// error). Anywhere else it may be a name the user chose, so it stays untouched.
const TERM_TEMPLATE=/^(?:Adjust|Decrease|Increase|Already used by|Used by:|Save and|Source ·|Could not read the file\.|Could not finish|Choose a format|Close split view)|(?:without saving|saved colors \(\{1\}\)|\(Default\)|\(current region\)|characters)$/;
function compileTemplate(source,target){
  const numeric=/^\{0\} (?:found|selected|replaced|characters|rows)\b/.test(source),order=[];
  const pattern=source.split(/(\{\d\}|\(s\))/).map((part,index,parts)=>{
    if(part==='(s)')return's?';
    if(!/^\{\d\}$/.test(part))return escapePattern(part);
    order.push(part[1]);
    const counts=numeric||parts[index+2]==='(s)'&&/^ [\w ]+$/.test(parts[index+1]);
    return counts?'([\\d.,]+)':'([\\s\\S]+?)';
  }).join('');
  return{pattern:new RegExp(`^${pattern}$`),order,target,translateValues:TERM_TEMPLATE.test(source),weight:source.replace(/\{\d\}|\(s\)/g,'').length};
}
let latestLoad=0;
export async function loadLanguage(code){
  const load=++latestLoad;
  if(!OTHER_LANGUAGES.some(language=>language.code===code)){active=null;return}
  const entries=Object.entries(await dictionaries[`./locales/${code}.json`]());
  if(load!==latestLoad)return;
  const exact=new Map(entries.filter(([source])=>!/\{\d\}/.test(source)));
  active={
    code,exact,cache:new Map(),plural:new Intl.PluralRules(code),
    anyCase:new Map([...exact].map(([source,target])=>[source.toLowerCase(),target])),
    templates:entries.filter(([source])=>/\{\d\}/.test(source)).map(([source,target])=>compileTemplate(source,target)).sort((a,b)=>b.weight-a.weight)
  };
}
// "left" inside a sentence: find "Left" and keep the lower case. German nouns stay as they are.
function lowercaseTerm(value){
  const term=active.anyCase.get(value.toLowerCase());
  return term&&active.code!=='de'&&/^\p{Ll}/u.test(value)?term[0].toLocaleLowerCase(active.code)+term.slice(1):term;
}
function fillTemplate(text){
  for(const{pattern,order,target,translateValues}of active.templates){
    const found=text.match(pattern);
    if(!found)continue;
    const values={};order.forEach((key,index)=>{values[key]=found[index+1]});
    const isCount=value=>/^[\d.,]+$/.test(value||'');
    // [one|other] follows the closest number before it, or the first one after it.
    let count=values[[...target.matchAll(/\{(\d)\}/g)].map(match=>match[1]).find(key=>isCount(values[key]))];
    return target.replace(/\{(\d)\}|\[([^[\]|]*)\|([^[\]|]*)\]/g,(_,key,one,other)=>{
      if(key===undefined)return active.plural.select(Number(String(count).replaceAll(',','')))==='one'?one:other;
      const value=values[key];
      if(isCount(value))count=value;
      return translateValues?active.exact.get(value)??lowercaseTerm(value)??value:value;
    });
  }
}
export function localized(value){
  if(!active||typeof value!=='string'||!/[a-z]{2}/i.test(value))return value;
  const text=value.trim();
  let result=active.exact.get(text);
  if(result===undefined){
    if(!active.cache.has(text)){
      if(active.cache.size>3000)active.cache.clear();
      active.cache.set(text,text.length<2000?fillTemplate(text):undefined);
    }
    result=active.cache.get(text);
  }
  return result===undefined?value:value.replace(text,()=>result);
}
