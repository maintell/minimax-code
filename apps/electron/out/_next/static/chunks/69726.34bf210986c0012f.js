(self.webpackChunk_N_E=self.webpackChunk_N_E||[]).push([[69726,95924],{13049:function(e,t,n){"use strict";n.d(t,{WY:function(){return l},n9:function(){return a},qH:function(){return i},r9:function(){return r}});var o=n(42385);let r={background:"--bg_interaction_accent_focus_blue",border:"--icon_default_inverted",text:"--text_default_inverted_static",shadow:"--shadow_default"},i={markerBackground:r.background,markerBorder:r.border,markerText:r.text,markerShadow:r.shadow},a={size:24,width:"auto",borderWidth:2,borderRadius:999,paddingInline:4,fontWeight:500,fontSize:14,lineHeight:20,letterSpacing:0,fontFamily:o.IF,shadow:{offsetX:0,offsetY:0,blurRadius:24,figmaRadius:48,figmaSpread:-12},cursor:"pointer"};function l(e){return{number:e.number,label:String(e.number),interaction:e.interaction??"idle",visible:e.visible??!0,anchor:e.anchor}}},12230:function(e,t,n){"use strict";n.d(t,{y:function(){return s}});var o=n(27573),r=n(7653),i=n(13049),a=n(32425);function l(e){return`var(${e})`}let s=(0,r.forwardRef)(function(e,t){let{number:n,variant:r="default",anchorContext:s,interaction:c="idle",visible:d=!0,onActivate:u,ariaLabel:m=`Comment ${n}`,className:f,style:p,testId:h,selectionUi:g=!1,...v}=e,b=(0,i.WY)({number:n,interaction:c,visible:d,anchor:s});return b.visible?(0,o.jsx)("button",{...v,ref:t,type:"button","aria-label":m,disabled:"disabled"===b.interaction,"data-comment-marker":"true","data-comment-marker-variant":r,"data-comment-marker-state":b.interaction,"data-comment-anchor-surface":b.anchor.surface,"data-comment-anchor-context":b.anchor.contextId,"data-comment-anchor-selection-kind":b.anchor.selectionKind,"data-testid":h,"data-chat-selection-ui":g?"true":void 0,className:`desktop-text-ui-assist ${f??""}`,onMouseDown:e=>e.preventDefault(),onClick:e=>{e.preventDefault(),e.stopPropagation(),u()},style:{boxSizing:"border-box",appearance:"none",WebkitAppearance:"none",display:"inline-flex",flex:"0 0 auto",alignItems:"center",justifyContent:"center",width:i.n9.width,height:i.n9.size,minWidth:i.n9.size,paddingBlock:0,paddingInline:i.n9.paddingInline,borderStyle:"solid",borderWidth:i.n9.borderWidth,borderColor:"cross-chat"===r?"var(--border_accent)":l(i.r9.border),borderRadius:i.n9.borderRadius,background:"cross-chat"===r?"var(--bg_reference_session)":l(i.r9.background),color:"cross-chat"===r?"var(--icon_default_accent)":l(i.r9.text),boxShadow:`${i.n9.shadow.offsetX}px ${i.n9.shadow.offsetY}px ${i.n9.shadow.blurRadius}px ${l(i.r9.shadow)}`,fontFamily:`var(--mcode-font-family-ui, ${i.n9.fontFamily})`,fontSize:(0,a.desktopTypographyFontSize)(i.n9.fontSize),fontWeight:i.n9.fontWeight,lineHeight:(0,a.desktopTypographyLineHeight)(i.n9.lineHeight),letterSpacing:i.n9.letterSpacing,textAlign:"center",cursor:"disabled"===b.interaction?"default":i.n9.cursor,...p},children:b.label}):null})},54781:function(e,t,n){"use strict";n.d(t,{V:function(){return d}});var o=n(27573),r=n(7653),i=n(3458),a=n(41317),l=n(32425),s=n(12230),c=n(9813);function d(e){let{items:t,onOpenEdit:n,activeContextId:a=null,hostRef:l,anchorSurface:s,testIdPrefix:d,selectionUi:m=!1,selectionUiAttribute:f}=e,[p,h]=(0,r.useState)([]);if((0,r.useEffect)(()=>{if(0===t.length){h(e=>0===e.length?e:[]);return}let e=()=>{let e=l?.current??null,n=e?.getBoundingClientRect()??null,o=e?.scrollTop??0,r=e?.scrollLeft??0,i=[];for(let e of t){let t;let a=e.resolveRange();if(a){let e=a.getClientRects();t=e[e.length-1]}if(!t){let n=e.resolveElement?.();n&&(t=n.getBoundingClientRect())}t&&i.push({...e,top:n?t.top-n.top+o:t.top,left:n?t.right-n.left+r:t.right})}h(e=>e.length===i.length&&e.every((e,t)=>{let n=i[t];return!!n&&e.contextId===n.contextId&&e.referenceNumber===n.referenceNumber&&e.comment===n.comment&&e.markerVariant===n.markerVariant&&e.tooltip===n.tooltip&&e.quotedText===n.quotedText&&e.selectionKind===n.selectionKind&&e.value===n.value&&.5>Math.abs(e.top-n.top)&&.5>Math.abs(e.left-n.left)})?e:i)};e();let n=0,o=()=>{n||(n=window.requestAnimationFrame(()=>{n=0,e()}))};window.addEventListener("resize",o,{passive:!0}),window.addEventListener("scroll",o,{passive:!0,capture:!0});let r=l?.current??null,i="undefined"==typeof ResizeObserver?null:new ResizeObserver(o);r&&i?.observe(r);let a=r&&"undefined"!=typeof MutationObserver?new MutationObserver(o):null;return a?.observe(r,{childList:!0,subtree:!0,characterData:!0,attributes:!0,attributeFilter:["class","style","hidden","open"]}),()=>{n&&window.cancelAnimationFrame(n),window.removeEventListener("resize",o),window.removeEventListener("scroll",o,{capture:!0}),i?.disconnect(),a?.disconnect()}},[a,l,t]),"undefined"==typeof document||!t.length||0===p.length)return null;let g=l?.current??null,v=g??document.body,b=g?"absolute":"fixed";return(0,i.createPortal)((0,o.jsx)("div",{"data-preview-text-selection-ui":"true",className:`${g?"absolute inset-0":"fixed inset-0"} pointer-events-none`,style:{zIndex:c.MK},children:p.map(e=>(0,o.jsx)(u,{position:e,positionMode:b,anchorSurface:s,testIdPrefix:d,selectionUi:m,selectionUiAttribute:f,isActive:e.contextId===a,onOpenEdit:()=>n(e.value)},e.contextId))}),v)}function u(e){let{position:t,positionMode:n,anchorSurface:i,testIdPrefix:c,selectionUi:d,selectionUiAttribute:u,isActive:m,onOpenEdit:f}=e,p=(0,r.useMemo)(()=>({position:n,top:Math.round(t.top),left:Math.round(t.left),zIndex:5,transform:"translate(-50%, -100%)"}),[t.left,t.top,n]),h=t.tooltip??(t.comment.trim()||t.quotedText);return(0,o.jsx)(a.Z,{placement:"top",arrow:!1,mouseEnterDelay:.05,title:h?(0,o.jsx)("span",{className:"line-clamp-2 break-words",children:h}):null,overlayStyle:{maxWidth:320},overlayInnerStyle:{display:"flex",height:"auto",minHeight:0,alignItems:"center",fontSize:(0,l.desktopTypographyFontSize)(12),lineHeight:(0,l.desktopTypographyLineHeight)(16),padding:"6px 10px"},children:(0,o.jsx)(s.y,{...u?{[u]:"true"}:{},number:t.referenceNumber,variant:t.markerVariant,interaction:m?"active":"idle",anchorContext:{surface:i,contextId:t.contextId,selectionKind:t.selectionKind},selectionUi:d,testId:`${c}-${t.contextId}`,ariaLabel:`Comment ${t.referenceNumber}`,onActivate:f,className:"pointer-events-auto",style:p})})}},9813:function(e,t,n){"use strict";n.d(t,{MK:function(){return o},Qv:function(){return r},gm:function(){return a},mu:function(){return i}});let o=20,r=21,i=100,a=101},46511:function(e,t,n){"use strict";n.d(t,{GC:function(){return i},QR:function(){return u},Vh:function(){return r},YA:function(){return a}});var o=n(7653);let r={stored:"mavis-chat-selection",active:"mavis-chat-selection-active"},i={stored:"mavis-preview-selection",active:"mavis-preview-selection-active"},a={stored:"mavis-file-panel-selection",active:"mavis-file-panel-selection-active"},l="mavis-chat-selection-highlight-style",s=`
::highlight(${r.stored}),
::highlight(${i.stored}) {
  background-color: transparent;
  color: inherit;
  text-decoration-line: underline;
  text-decoration-color: var(--border_accent);
  text-decoration-thickness: 1px;
  text-underline-offset: 2px;
  text-decoration-skip-ink: none;
}
::highlight(${r.active}),
::highlight(${i.active}),
::highlight(${a.stored}),
::highlight(${a.active}) {
  background-color: transparent;
  background-color: var(--bg_interaction_accent_focus_highlight);
  color: inherit;
}
`,c=new Set,d=new Map;function u(e,t,n){(0,o.useEffect)(()=>{if(!function(){let e=globalThis;return!!(e.CSS?.highlights&&"function"==typeof e.Highlight)}())return;let o=function(){let e=document.querySelector(`style#${l}`);if(e)return e.textContent!==s&&(e.textContent=s),e;let t=document.createElement("style");return t.media="not all",t.id=l,t.textContent=s,document.head.appendChild(t),t}();if(!e.length&&null===t)return;let r=globalThis,i=r.Highlight,a=r.CSS?.highlights;if(!a)return;let u=JSON.stringify([n.stored,n.active]),m=d.get(u)??new Set;d.set(u,m);let f={targets:e,activeContextId:t};m.add(f);let p=()=>{let e=new Set(Array.from(m,e=>e.activeContextId).filter(e=>null!==e)),t=[],r=[];for(let n of Array.from(m).flatMap(e=>e.targets))for(let o of n.resolveRanges?.()??(()=>{let e=n.resolveRange();return e?[e]:[]})())e.has(n.contextId)?r.push(o):(n.shouldPaintStoredRange?.(o)??!0)&&t.push(o);t.length||r.length?c.add(u):c.delete(u);let l=c.size?"all":"not all";o.media!==l&&(o.media=l),a.delete(n.stored),a.delete(n.active),t.length>0&&a.set(n.stored,new i(...t)),r.length>0&&a.set(n.active,new i(...r))};p();let h=0,g=()=>{h||(h=window.requestAnimationFrame(()=>{h=0,p()}))};window.addEventListener("resize",g,{passive:!0}),window.addEventListener("scroll",g,{passive:!0,capture:!0});let v="undefined"==typeof MutationObserver||"undefined"==typeof document?null:new MutationObserver(g);return v?.observe(document.body,{childList:!0,subtree:!0,characterData:!0}),()=>{h&&window.cancelAnimationFrame(h),window.removeEventListener("resize",g),window.removeEventListener("scroll",g,{capture:!0}),v?.disconnect(),m.delete(f),p(),0===m.size&&d.delete(u)}},[t,n,e])}},46855:function(e,t,n){"use strict";n.d(t,{D:function(){return k}});var o=n(27573),r=n(7653),i=n(4605),a=n(73374),l=n(42050),s=n(58291),c=n(37511),d=n(65591),u=n(53851),m=n(90339),f=n(51904),p=n(99776),h=n(36873),g=n(49817),v=n(13156),b=n(82875),x=n(30060),w=n(68445),y=n(84819);function k(e){let{fileName:t,error:n,workspaceDir:k,filePath:C,onRetry:E}=e,S=(0,i.$1)(),_=(0,c.X6)();(0,r.useEffect)(()=>{S?.fail(n)},[n,S]);let[I,M]=(0,r.useState)(!1),N=n instanceof p.MS&&(404===n.status||"NOT_FOUND"===n.code),L=n instanceof p.MS&&(403===n.status||"FORBIDDEN"===n.code),B=k&&C?(0,u.b9)(_,k,C):null,R=!N&&s.isElectron&&!!B&&d.dp.can("showInFolder",B)&&!(0,x.q)(),O=N||!B||(0,x.q)()||"remote-runtime"!==(0,u.f_)(B.host)?null:B,T=!!O&&"hidden"!==d.dp.openEntry(O).state,j=!!O&&m.BU.can("download",O.host),A=(0,b.vD)(n),D=!!E&&!N&&!A&&!(n instanceof v.MJ),$=A?(0,f.t)("file_viewer.text_preview_too_large"):n instanceof v.MJ?(0,f.t)(R?"file_viewer.office_preview_limit_local":"file_viewer.office_preview_limit",{limit:n.maxBytes/1048576}):N||L?(0,w.Z2)(n):(0,f.t)("file_viewer.office_preview_unavailable"),P=async()=>{if(!(!R||(0,x.q)())&&!I&&B){M(!0);try{await d.dp.reveal(B)}catch(e){(0,w.A1)(e)}finally{M(!1)}}},H=async()=>{if(O)try{let e=await m.BU.download(O);e&&g.useToastStore.getState().addToast("success",(0,f.t)("file_transfer.downloaded",{path:e}))}catch(e){g.useToastStore.getState().addToast("error",(0,h.i)(e,(0,m.Zk)(e)))}};return(0,o.jsx)("div",{className:"flex h-full min-h-0 flex-1 overflow-auto bg-bg_default_primary p-6",children:(0,o.jsxs)("div",{role:"alert",className:"m-auto flex w-full max-w-[360px] flex-col items-center gap-6",children:[(0,o.jsx)(y.N,{icon:(0,o.jsx)(l.V,{fileName:t,size:52,borderRadius:520/38}),title:(0,f.t)(A?"file_viewer.binary_not_displayed":"file_viewer.office_preview_failed"),description:$}),(R||D||T||j)&&(0,o.jsxs)("div",{className:"flex max-w-full flex-wrap justify-center gap-4",children:[T&&O&&(0,o.jsx)(a.z,{type:"button",variant:"gray",size:"default",typographyRole:"ui-button-strong",className:y._,onClick:()=>void(0,w.eX)(O),children:(0,o.jsx)("span",{className:"px-1",children:(0,f.t)("file_viewer.open_with_default_app")})}),j&&(0,o.jsx)(a.z,{type:"button",variant:"gray",size:"default",typographyRole:"ui-button-strong",className:y._,onClick:()=>void H(),children:(0,o.jsx)("span",{className:"px-1",children:(0,f.t)("previewer.download_to_local")})}),R&&(0,o.jsx)(a.z,{type:"button",variant:"gray",size:"default",typographyRole:"ui-button-strong",className:y._,disabled:I,onClick:()=>void P(),children:(0,o.jsx)("span",{className:"px-1",children:(0,f.t)("file_viewer.open_folder")})}),D&&(0,o.jsx)(a.z,{type:"button",variant:"black",size:"default",typographyRole:"ui-button-strong",className:y._,onClick:()=>{S?.retry(),E?.()},children:(0,o.jsx)("span",{className:"px-1",children:(0,f.t)("common.retry")})})]})]})})}},4605:function(e,t,n){"use strict";n.d(t,{$1:function(){return l},W8:function(){return a},jK:function(){return s},qn:function(){return d}});var o=n(27573),r=n(7653),i=n(95564);let a=(0,r.createContext)(void 0),l=()=>(0,r.useContext)(a);function s(e){let{children:t}=e;return l()?t:(0,o.jsx)(c,{...e})}function c(e){let{identity:t,active:n,error:l,children:s,...c}=e,d=(0,r.useMemo)(()=>(0,i.Md)(c),[t,c.sessionId,c.source]);return(0,r.useEffect)(()=>d.connect(),[d]),(0,r.useEffect)(()=>{!1!==n&&l&&d.fail(l),d.setActive(!1!==n),!1===n&&d.cancel()},[d,n,l]),(0,o.jsx)(a.Provider,{value:d,children:s})}function d(e,t){let n,o=arguments.length>2&&void 0!==arguments[2]&&arguments[2],r=!1;return(0,i.oT)(()=>{e?.stage("first_render",t),n=requestAnimationFrame(()=>{(0,i.oT)(()=>{n=requestAnimationFrame(()=>{r||e?.ready(t,o)})})})}),()=>{(0,i.oT)(()=>{r=!0,void 0!==n&&cancelAnimationFrame(n)})}}},7545:function(e,t,n){"use strict";n.d(t,{G:function(){return c},O:function(){return d}});var o=n(27573),r=n(7653),i=n(85942),a=n(51904),l=n(45255),s=n(71412);let c=126;function d(e){let{mode:t,startLine:n,endLine:c,value:d,onSubmit:u,onSend:m,onCancel:f,onDelete:p,onEdit:h,submitOnOutsideClick:g=!1,bodyTestId:v,testIdPrefix:b}=e,[x,w]=(0,r.useState)(d),[y,k]=(0,r.useState)(d),[C,E]=(0,r.useState)(!1),[S,_]=(0,r.useState)(!1),[I,M]=(0,r.useState)(!1),N=(0,l.xL)(e=>e.subUserName||e.userName),L=(0,l.xL)(l.Jh);(0,r.useEffect)(()=>{M(!1)},[L]),(0,r.useEffect)(()=>{w(d),k(d)},[d]),(0,r.useEffect)(()=>{"composer"===t&&E(!1)},[t]);let B=(0,r.useCallback)(()=>{let e=y.trim();w(e),k(e),E(!0),_(!1),u(e)},[y,u]),R=(0,r.useCallback)(()=>{k(x),E(!0),f?.()},[x,f]);if("composer"===t&&!C)return(0,o.jsx)(s.j,{startLine:n,endLine:c,value:y,onChange:k,onSubmit:B,...m?{onSend:m}:{},onCancel:R,...p?{onDelete:p}:{},showCancel:!0,showDelete:!!p,optionalComment:!0,embedded:!0,deleteControl:"icon",submitOnOutsideClick:g,testIdPrefix:b});let O=(0,a.t)(n===c?"code_review.commented_on_line":"code_review.commented_on_lines",{startLine:n,endLine:c});return(0,o.jsxs)("div",{className:`flex w-full flex-col overflow-hidden rounded-2xl border border-border_light bg-bg_grouped_tertiary font-sans text-text_default_primary ${S?"":"min-h-[126px] max-h-[226px]"}`,"data-testid":b,"data-collapsed":S?"true":"false",children:[(0,o.jsxs)("button",{type:"button",className:"flex h-12 w-full shrink-0 items-center gap-1 p-2 text-left","data-testid":`${b}-toggle`,"aria-expanded":!S,onClick:()=>_(e=>!e),children:[(0,o.jsx)("span",{className:"flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg",children:L&&!I?(0,o.jsx)("img",{src:L,alt:N||(0,a.t)("message.item.sender_you"),className:"size-5 rounded-full object-cover",referrerPolicy:"no-referrer",crossOrigin:"anonymous",onError:()=>M(!0)}):(0,o.jsx)(i.vo$,{size:20,className:"text-icon_default_tertiary"})}),(0,o.jsx)("span",{className:"desktop-text-ui-body-strong min-w-0 flex-1 truncate text-[14px] font-medium leading-5",children:N||(0,a.t)("message.item.sender_you")}),(0,o.jsx)("span",{className:"desktop-text-ui-assist shrink-0 text-[12px] leading-4 text-text_default_tertiary",children:O}),S?(0,o.jsx)(i.DU3,{size:16,className:"shrink-0 text-icon_default_secondary"}):(0,o.jsx)(i.GiZ,{size:16,className:"shrink-0 text-icon_default_secondary"})]}),S?null:(0,o.jsxs)("div",{className:"flex min-h-0 flex-1 flex-col",children:[x.trim()?(0,o.jsx)("button",{type:"button",className:"desktop-text-chat-body block min-h-0 w-full flex-1 overflow-y-auto whitespace-pre-wrap break-words px-3 pb-3 text-left text-[14px] leading-5 text-text_default_primary","data-testid":v??`${b}-body`,onClick:h,children:x}):null,p||h?(0,o.jsxs)("div",{className:"mt-auto flex shrink-0 items-center justify-end gap-2 px-3 pb-3",children:[(0,o.jsx)("div",{className:"mr-auto flex min-w-0 items-center gap-2",children:p?(0,o.jsx)("button",{type:"button",className:"flex size-8 shrink-0 items-center justify-center rounded-lg text-text_default_tertiary transition-colors hover:bg-bg_interaction_secondary_hover hover:text-text_status_error focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border_accent","aria-label":(0,a.t)("common.delete"),"data-testid":`${b}-delete`,onClick:p,children:(0,o.jsx)(i.pJl,{size:18})}):null}),h?(0,o.jsx)("button",{type:"button",className:"desktop-text-ui-small-strong flex h-8 min-w-[68px] items-center justify-center rounded-lg bg-bg_interaction_secondary_default px-3 text-[14px] font-medium leading-5 text-text_label_secondary_default transition-colors hover:bg-bg_interaction_secondary_hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-border_accent","data-testid":`${b}-edit`,onClick:h,children:(0,a.t)("common.edit")}):null]}):null]})]})}},65817:function(e,t,n){"use strict";n.d(t,{A:function(){return K}});var o=n(27573),r=n(53559),i=n(8556),a=n(79707),l=n(7653),s=n(3458),c=n(91576),d=n(51904),u=n(42940),m=n(95777),f=n(26063),p=n(34721),h=n(8770),g=n(47482),v=n(7545);let b=v.G+8+12;function x(e){let t=Number(e.attributes.endLine||e.attributes.startLine||1);return Number.isFinite(t)&&t>0?Math.floor(t):1}function w(e){let{block:t,zIndex:n,onSave:r,onEdit:i,onDelete:a,onComposerHostChange:s,onHeightChange:c}=e,d=t.item,u=(0,l.useRef)(null),m=(0,l.useRef)(null);return(0,l.useLayoutEffect)(()=>{if(t.composer&&t.portalComposer)return s?.(m.current),()=>s?.(null)},[t.composer,t.portalComposer,s]),(0,l.useLayoutEffect)(()=>{let e=u.current;if(!e)return;let n=()=>{let n=Math.ceil(e.getBoundingClientRect().height||e.offsetHeight||b);n>0&&c(t.id,n)};if(n(),"undefined"==typeof ResizeObserver)return;let o=new ResizeObserver(n);return o.observe(e),()=>o.disconnect()},[t.id,c]),(0,o.jsx)("div",{ref:u,className:"code-view-inline-comment pointer-events-none box-border w-full basis-full","data-testid":`code-text-selection-inline-comment-${t.id}`,style:void 0!==n?{position:"relative",zIndex:n}:void 0,children:(0,o.jsx)("div",{className:"box-border",style:{width:"100%",paddingLeft:"calc(var(--code-line-number-width) + 16px)",paddingRight:16,paddingTop:8,paddingBottom:12},children:t.composer?d?t.portalComposer?(0,o.jsx)("div",{ref:m,className:"pointer-events-auto w-full"}):(0,o.jsx)("div",{className:"pointer-events-auto w-full",children:(0,o.jsx)(v.O,{mode:"composer",startLine:Number(d.attributes.startLine||x(d)),endLine:x(d),value:d.feedback,onSubmit:e=>r?.(f.Sb(d,e)),onCancel:()=>a?.(d.contextId),...a?{onDelete:()=>a(d.contextId)}:{},submitOnOutsideClick:!0,testIdPrefix:"code-text-selection-comment"})}):null:d?(0,o.jsx)("div",{className:"pointer-events-auto w-full",children:(0,o.jsx)(v.O,{mode:"comment",startLine:Number(d.attributes.startLine||x(d)),endLine:x(d),value:d.feedback,onSubmit:e=>r?.({...d,feedback:e}),onEdit:()=>i?.(d),bodyTestId:`code-text-selection-inline-comment-composer-text-${d.contextId}`,...a?{onDelete:()=>a(d.contextId)}:{},testIdPrefix:`code-text-selection-comment-card-${d.contextId}`})}):null})})}var y=n(62340);function k(e){let{block:t,zIndex:n,onHandle:r,onHeightChange:i}=e,a=(0,l.useRef)(null);return(0,l.useLayoutEffect)(()=>{let e=a.current;if(!e)return;let n=()=>{let n=Math.ceil(e.getBoundingClientRect().height||e.offsetHeight||200);n>0&&i(t.id,n)};if(n(),"undefined"==typeof ResizeObserver)return;let o=new ResizeObserver(n);return o.observe(e),()=>o.disconnect()},[t.id,i]),(0,o.jsx)("div",{ref:a,className:"code-view-inline-comment pointer-events-none box-border w-full basis-full","data-testid":"code-review-inline-comment-block",style:void 0!==n?{position:"relative",zIndex:n}:void 0,children:(0,o.jsx)("div",{className:"box-border",style:{width:"100%",paddingLeft:"calc(var(--code-line-number-width) + 16px)",paddingRight:16,paddingTop:8,paddingBottom:12},children:(0,o.jsx)(y.Z,{comment:t.comment,path:t.path,className:"pointer-events-auto w-full",testId:"code-review-inline-comment",toggleTestId:"code-review-comment-toggle",handleTestId:"code-review-handle-comment",...r?{onHandle:r}:{}})})})}var C=n(75482);class E{rowRef(e){let t=this.rowRefs.get(e);return t||(t=t=>{this.onRowElement?.(t),t?(this.rows.set(e,t),this.lineByRow.set(t,e)):this.rows.delete(e)},this.rowRefs.set(e,t)),t}contentRef(e){let t=this.contentRefs.get(e);return t||(t=t=>{t?this.contents.set(e,t):this.contents.delete(e)},this.contentRefs.set(e,t)),t}isMounted(e){return this.contents.has(e)}hasUnmountedLine(e,t){for(let n=e;n<=t;n+=1)if(!this.contents.has(n))return!0;return!1}lineOf(e){for(let t=e;t;t=t.parentNode){let e=this.lineByRow.get(t);if(void 0!==e)return this.rows.get(e)===t?e:null}return null}toPosition(e,t,n){let o;let r=this.lineOf(e);if(null===r)return null;let i=this.contents.get(r),a=n[r];if(!i||void 0===a)return null;if(i===e||i.contains(e)){let n=(0,m.c4)(i,e,t);return n>=0&&n<=a.length?{lineIndex:r,column:n}:null}let l=document.createRange();l.selectNodeContents(i);try{o=l.comparePoint(e,t)}catch{return null}if(o<0)return{lineIndex:r,column:0};if(o>0&&e.contains(i)){let n=document.createRange();if(n.setStart(l.endContainer,l.endOffset),n.setEnd(e,t),""===n.toString())return{lineIndex:r,column:a.length}}return null}toDomPoint(e){let t=this.contents.get(e.lineIndex);if(!t)return null;let n=document.createTreeWalker(t,NodeFilter.SHOW_TEXT),o=e.column;for(let e=n.nextNode();e;e=n.nextNode()){let t=e.nodeValue?.length??0;if(o<=t)return{node:e,offset:o};o-=t}return 0===o?{node:t,offset:0}:null}constructor(){this.onRowElement=null,this.rows=new Map,this.contents=new Map,this.lineByRow=new WeakMap,this.rowRefs=new Map,this.contentRefs=new Map}}function S(e,t,n){let o=e.toPosition(t.startContainer,t.startOffset,n),r=e.toPosition(t.endContainer,t.endOffset,n);if(!o||!r||r.lineIndex<=o.lineIndex||!e.hasUnmountedLine(o.lineIndex,r.lineIndex))return null;let i=[(n[o.lineIndex]??"").slice(o.column)];for(let e=o.lineIndex+1;e<r.lineIndex;e+=1)i.push(n[e]??"");return i.push((n[r.lineIndex]??"").slice(0,r.column)),i.join("\n")}function _(e,t){return e?.lineIndex===t?.lineIndex&&e?.column===t?.column}function I(e,t,n,o){return t?e.toPosition(t,n,o):null}function M(e){return e?Array.from(new Set([e.anchor?.lineIndex,e.focus?.lineIndex].filter(e=>void 0!==e))):[]}function N(e,t,n){if("function"==typeof e.setBaseAndExtent){e.setBaseAndExtent(t.node,t.offset,n.node,n.offset);return}let o=document.createRange();o.setStart(t.node,t.offset),o.setEnd(n.node,n.offset),e.removeAllRanges(),e.addRange(o)}var L=n(5268),B=n(77575),R=n(72890),O=n(31162),T=n(10853),j=n(18397),A=n(32425);let D="mavis-code-chat-selection",$="mavis-code-chat-selection-highlight-style",P=`
::highlight(${D}) {
  background-color: var(--bg_interaction_accent_focus_highlight);
  color: var(--text_default_primary);
}
`;function H(){let e=globalThis;e.CSS?.highlights?.delete(D)}function z(e,t,n,r){if(0===n.length)return e;let i=[],a=0;for(let l of n){let n=Math.max(0,l.start-t),s=Math.min(e.length,l.end-t);if(s<=0||n>=e.length||s<=n)continue;n>a&&i.push(e.slice(a,n));let c=r?.lineIndex===l.lineIndex&&r.start===l.start&&r.end===l.end;i.push((0,o.jsx)("mark",{"data-testid":"code-view-find-match","data-current":c?"true":void 0,className:c?O.Ab:O.EE,children:e.slice(n,s)},`${l.lineIndex}:${l.start}:${t}`)),a=s}return a<e.length&&i.push(e.slice(a)),i.length>0?i:e}function F(){return new Promise(e=>{if("function"==typeof window.requestAnimationFrame){window.requestAnimationFrame(e);return}window.setTimeout(()=>e(performance.now()),16)})}async function q(e,t,n){let o=performance.now();for(;performance.now()-o<1200;){if(Array.from(e.querySelectorAll(".code-view-row[data-line]")).some(e=>{let o=Number(e.dataset.line);return Number.isInteger(o)&&o>=t&&o<=n}))return!0;await F()}return!1}async function W(e){let t=performance.now(),n=t,o=e.scrollTop;for(;performance.now()-t<800;){await F();let t=performance.now();if(Math.abs(e.scrollTop-o)>.5){o=e.scrollTop,n=t;continue}if(t-n>=80)return}}function U(e,t,n){let o=window.getSelection?.();if(!o||0===o.rangeCount||o.isCollapsed)return null;let r=(S(t,o.getRangeAt(0),n)??o.toString()).trimEnd();if(!r.trim())return null;let i=o.getRangeAt(0);try{if(!i.intersectsNode(e))return null}catch{if(!e.contains(i.commonAncestorContainer))return null}let a=function(e,t){let n=[];return(t.querySelectorAll(".code-view-row").forEach(t=>{let o=function(e){let t=Number(e.getAttribute("data-index"));return!Number.isInteger(t)||t<0?null:t+1}(t);if(null!==o)try{e.intersectsNode(t)&&n.push(o)}catch{}}),0===n.length)?null:[Math.min(...n),Math.max(...n)]}(i,e);if(!a)return null;let l=e.querySelector(`.code-view-row[data-line='${a[0]}'] .code-view-line-content`),s=e.querySelector(`.code-view-row[data-line='${a[1]}'] .code-view-line-content`),c=l?(0,m.c4)(l,i.startContainer,i.startOffset):-1,d=s?(0,m.c4)(s,i.endContainer,i.endOffset):-1;return{selectedText:r,startLine:a[0],endLine:a[1],...c>=0?{startColumn:c}:{},...d>=0?{endColumn:d}:{}}}function V(e){return"edit"===e.attributes.intent||"edit"===e.attributes.requestedAction||"edit"===e.attributes.sourceAction}function K(e){let{content:t,...n}=e;return(0,o.jsx)(a.s,{content:t,...n,children:(0,o.jsx)(Q,{content:t,...n})})}function Q(e){let{content:t,fileName:a,filePath:s,overlayRightInset:d="0px",onAddSelectionToChat:m,onTextSelectionComment:y,onTextSelectionSend:O,onTextSelectionCommentRemove:K,onTextSelectionEditComposerChange:Q,onTextSelectionEditAccept:Y,onTextSelectionEditReject:J,enableTextSelectionEditAction:Z=!1,textSelectionEditDiffs:ee=[],textSelectionComments:et=[],textSelectionCommentVariant:en,showCommentAnchors:eo=!0,showCommentHighlights:er=!0,commentHighlightNames:ei,selectionSurface:ea,hideInlineCommentBlock:el=!1,textSelectionEditRequest:es,lineStart:ec,lineEnd:ed,focusRequestId:eu,onFocusRequestConsumed:em,reviewComment:ef,onHandleReviewComment:ep,sessionSearchActive:eh}=e,eg=void 0!==eh,ev=(0,r.fP)(),eb=null!==ev,ex=(0,T.G)(),ew=(0,j.yd)(),ey=(0,A.getDesktopTypographyScene)(ex).code.block,ek=ew?ey.lineHeight:18,eC=(0,l.useRef)(null),eE=(0,l.useRef)(null),eS=(0,l.useRef)(null),e_=(0,l.useRef)(0),eI=(0,l.useRef)(0),eM=(0,l.useRef)(null),eN=(0,l.useRef)(!1),eL=(0,l.useRef)(!1),eB=(0,l.useRef)(null),[eR,eO]=(0,l.useState)(!1),[eT]=(0,l.useState)(()=>new E),[ej,eA]=(0,l.useState)(null),[eD,e$]=(0,l.useState)(null),[eP,eH]=(0,l.useState)(null),ez=(0,l.useRef)(null),[eF,eq]=(0,l.useState)(null),[eW,eU]=(0,l.useState)(null),[eV,eK]=(0,l.useState)(null),eQ=(0,l.useRef)(0),[eG,eX]=(0,l.useState)(!1),[eY,eJ]=(0,l.useState)(""),[eZ,e0]=(0,l.useState)(""),[e1,e2]=(0,l.useState)(0),e5="large"===en&&!el,e4=(0,L.vL)(e=>e.fileLineWrapEnabled);(0,l.useEffect)(()=>{"large"!==en&&(eq(null),eU(null))},[t,s,en]);let e3=(0,l.useMemo)(()=>t?t.split("\n"):Array.from({length:2},()=>""),[t]),e8=(0,l.useMemo)(()=>et.map(e=>(function(e,t,n,o){let r=Number(e.attributes.sourceStartOffset),i=Number(e.attributes.sourceEndOffset),a=Number.isFinite(r)&&r>=0&&r<=t.length?r:void 0,l=Number.isFinite(i)&&i>=0&&i<=t.length?i:void 0,s=Number(e.attributes.startLine),c=Number(e.attributes.endLine);if("markdown-preview"!==e.attributes.source&&s>0&&c>0)return e;let d=Number(e.attributes.markdownStartOffset??e.attributes.startOffset),u=Number(e.attributes.markdownOccurrenceIndex),m=(0,g.P)(t,e.text,Number.isFinite(d)?d:void 0,Number.isSafeInteger(u)&&u>=0?u:void 0),f="markdown-preview"===e.attributes.source&&void 0!==a&&void 0!==l&&function(e,t,n,o){if(o<=n)return!1;let r=e.slice(n,o),i=(0,g.P)(r,t);return i?.startOffset===0&&i.endOffset===r.length}(t,e.text,a,l),p="markdown-preview"===e.attributes.source?f?a:m?.startOffset:a??m?.startOffset;if(void 0===p)return e;let h="markdown-preview"===e.attributes.source?f?l:m?.endOffset??p+e.text.length:l??m?.endOffset??p+e.text.length,v=t.slice(0,p).split("\n").length,b=t.slice(0,Math.max(p,h)).split("\n").length;return{...e,targetPath:`${o||n}:${v}-${b}`,attributes:{...e.attributes,startLine:String(v),endLine:String(b)}}})(e,t,a,s)),[t,a,s,et]),e7=eG?eY.trim():"";(0,l.useEffect)(()=>{if(!e7){e0("");return}let e=setTimeout(()=>e0(e7),120);return()=>clearTimeout(e)},[e7]);let e6=e7?eZ:"",e9=(0,l.useMemo)(()=>(function(e,t){let n=t.trim().toLowerCase();if(!n)return[];let o=[];for(let t=0;t<e.length;t+=1){let r=(e[t]??"").toLowerCase(),i=0;for(;i<=r.length;){let e=r.indexOf(n,i);if(e<0)break;let a=e+n.length;o.push({lineIndex:t,start:e,end:a}),i=Math.max(a,e+1)}}return o})(e3,e6),[e6,e3]),te=e9[e1],tt=(0,l.useMemo)(()=>{let e=new Map;for(let t of e9){let n=e.get(t.lineIndex);n?n.push(t):e.set(t.lineIndex,[t])}return e},[e9]),tn=String(e3.length).length,to=(0,l.useMemo)(()=>(function(e){let t=1;for(let n of e)t=Math.max(t,function(e){let t=0;for(let n of e)"	"===n?t+=4-t%4:t+=1;return t}(n));return t+2})(e3),[e3]),tr=void 0===ec||0===e3.length?void 0:Math.max(1,Math.min(e3.length,ec)),ti=void 0===tr?void 0:Math.max(tr,Math.min(e3.length,ed??tr)),[ta,tl]=(0,l.useState)(()=>void 0===tr||void 0===ti?null:{lineStart:tr,lineEnd:ti,...void 0!==eu?{requestId:eu}:{}}),ts=ta?.lineStart,tc=ta?.lineEnd,td=ta?.requestId;(0,l.useEffect)(()=>{if(void 0===tr||void 0===ti){em||tl(null);return}tl(e=>e?.lineStart===tr&&e.lineEnd===ti&&e.requestId===eu?e:{lineStart:tr,lineEnd:ti,...void 0!==eu?{requestId:eu}:{}})},[eu,em,ti,tr]);let tu=(0,l.useMemo)(()=>{let e=new Map;if(ef){let t=Math.max(1,Math.min(e3.length,ef.endLine));e.set(t,200)}if(el)return e;let t=eF?.contextId;for(let n of[...e8.filter(e=>e.contextId!==t&&!V(e)),...eF?[eF]:[]]){let t=x(n);e.set(t,(e.get(t)??0)+b)}return e},[el,eF,e3.length,e8,ef]),{rangeExtractor:tm,selectAll:tf}=function(e){let{containerRef:t,registry:n,lines:o,highlightedLines:r}=e,i=(0,l.useRef)(null),a=(0,l.useRef)(o),s=(0,l.useRef)(!1),[c,d]=(0,l.useState)(0),u=(0,l.useCallback)(()=>{if(s.current)return;let e=t.current,o=window.getSelection?.(),r=null;if(e&&o&&o.rangeCount>0){let e=I(n,o.anchorNode,o.anchorOffset,a.current),t=I(n,o.focusNode,o.focusOffset,a.current);r=e||t?{anchor:e,focus:t}:null}i.current=r,M(r).some(e=>!n.isMounted(e))&&d(e=>e+1)},[t,n]),m=(0,l.useCallback)(e=>{let t=(0,C.MK)(e),n=M(i.current).filter(n=>n<e.count&&!t.includes(n));return 0===n.length?t:[...t,...n].sort((e,t)=>e-t)},[c]);(0,l.useEffect)(()=>{let e=()=>{s.current=!1};return document.addEventListener("pointerdown",e,!0),document.addEventListener("selectionchange",u),()=>{document.removeEventListener("pointerdown",e,!0),document.removeEventListener("selectionchange",u)}},[u]);let f=(0,l.useCallback)(()=>{let e=t.current,o=window.getSelection?.(),r=a.current;if(!e||!o||0===r.length)return!1;let l=r.length-1,c={lineIndex:0,column:0},u={lineIndex:l,column:r[l]?.length??0};i.current={anchor:c,focus:u};let m=n.toDomPoint(c),f=n.toDomPoint(u);return m&&f?(s.current=!1,N(o,m,f)):(s.current=!0,d(e=>e+1)),!0},[t,n]);return(0,l.useLayoutEffect)(()=>{a.current=o,s.current=!1,u()},[o,u]),(0,l.useLayoutEffect)(()=>{if(!s.current)return;let e=i.current,o=t.current,r=window.getSelection?.();if(!e?.anchor||!e.focus||!o||!r){s.current=!1;return}let a=n.toDomPoint(e.anchor),l=n.toDomPoint(e.focus);a&&l&&(s.current=!1,N(r,a,l))},[t,r,c,n]),(0,l.useLayoutEffect)(()=>{if(s.current)return;let e=i.current,o=t.current,r=window.getSelection?.();if(!e||!o||!r||0===r.rangeCount)return;let{anchor:l,focus:c}=e;if(!l||!c)return;let{anchorNode:d}=r;if(d?.isConnected&&!o.contains(d))return;let u=a.current,m=I(n,d,r.anchorOffset,u),f=I(n,r.focusNode,r.focusOffset,u);if(_(m,l)&&_(f,c))return;let p=n.toDomPoint(l),h=n.toDomPoint(c);p&&h&&N(r,p,h)},[t,r,n]),{rangeExtractor:m,selectAll:f}}({containerRef:eC,registry:eT,lines:e3,highlightedLines:ej}),tp=(0,c.MG)({count:e3.length,getScrollElement:()=>eC.current,rangeExtractor:tm,estimateSize:e=>ek+(tu.get(e+1)??0),overscan:20,measureElement:e=>{let t=e.querySelector(".code-view-line-main"),n=Math.ceil(t?.getBoundingClientRect().height||t?.offsetHeight||ek);return Math.max(ek,n+Array.from(e.querySelectorAll(".code-view-inline-comment")).reduce((e,t)=>e+Math.ceil(t.getBoundingClientRect().height||t.offsetHeight||b),0))}});eT.onRowElement=tp.measureElement;let th=tp.scrollToIndex,tg=(0,l.useCallback)(()=>{let e=eC.current;e&&e.querySelectorAll(".code-view-row").forEach(e=>{tp.measureElement(e)})},[tp]),tv=(0,l.useCallback)(()=>{if(null!==eB.current)return;let e=window.requestAnimationFrame(()=>{tg(),eB.current===e&&(eB.current=null)});eB.current=e},[tg]);(0,l.useEffect)(()=>{e2(0)},[eY,t]),(0,l.useEffect)(()=>{e1<e9.length||e2(Math.max(0,e9.length-1))},[e1,e9.length]),(0,l.useEffect)(()=>{eG&&te&&th(te.lineIndex,{align:"center",behavior:"smooth"})},[te,eG,th]),(0,l.useEffect)(()=>{tv()},[ek,t,e4,tv]),(0,l.useEffect)(()=>{if(!e4)return;let e=eC.current;if(!e||"undefined"==typeof ResizeObserver)return;let t=new ResizeObserver(()=>{tv()});return t.observe(e),tv(),()=>{t.disconnect(),null!==eB.current&&(window.cancelAnimationFrame(eB.current),eB.current=null)}},[e4,tv]),(0,l.useEffect)(()=>{let e=eC.current;if(!e||void 0===ts||void 0===tc){e$(null);return}let t=Math.floor((ts+tc)/2)-1,n=Math.max(0,ts-10-1),o=eI.current+1;eI.current=o;let r=!1;return void 0!==td&&em?.(td),e$(null),th(n,{align:"center",behavior:"auto"}),(async()=>{await F(),!r&&(th(t,{align:"center",behavior:"smooth"}),await q(e,ts,tc)&&!r&&(await W(e),r||e$(`${td??"range"}:${o}`)))})(),()=>{r=!0}},[td,tc,ts,em,th]),(0,l.useEffect)(()=>{let e=eC.current;if(!e)return;let t=()=>{eO(!0),eM.current&&window.clearTimeout(eM.current),eM.current=window.setTimeout(()=>{eO(!1),eM.current=null},700)};return e.addEventListener("scroll",t,{passive:!0}),()=>{e.removeEventListener("scroll",t),eM.current&&(window.clearTimeout(eM.current),eM.current=null)}},[]);let tb=e3.length;(0,l.useEffect)(()=>{let e=eC.current;if(!e)return;let n=n=>{let o=window.getSelection();if(!o||0===o.rangeCount||o.isCollapsed)return;let r=o.getRangeAt(0);try{if(!r.intersectsNode(e))return}catch{return}if(eN.current){n.preventDefault(),n.clipboardData?.setData("text/plain",t),eN.current=!1;return}let i=e.querySelectorAll(".code-view-row");if(0===i.length||tb<=i.length)return;let a=S(eT,r,e3);if(null!==a){n.preventDefault(),n.clipboardData?.setData("text/plain",a);return}try{let e=i[0],o=i[i.length-1];e&&o&&r.intersectsNode(e)&&r.intersectsNode(o)&&(n.preventDefault(),n.clipboardData?.setData("text/plain",t))}catch{}};return e.addEventListener("copy",n),()=>e.removeEventListener("copy",n)},[t,eT,e3,tb]),(0,l.useEffect)(()=>{if(!eP)return;let e=e=>{let t=e.target;t instanceof Node&&eE.current?.contains(t)||eH(null)},t=e=>{let t=e.target;if(t instanceof Node&&eE.current?.contains(t)){e.preventDefault();return}eH(null)},n=e=>{"Escape"===e.key&&eH(null)},o=()=>eH(null);return window.addEventListener("pointerdown",e,!0),window.addEventListener("contextmenu",t,!0),window.addEventListener("resize",o),window.addEventListener("scroll",o,!0),window.addEventListener("keydown",n),()=>{window.removeEventListener("pointerdown",e,!0),window.removeEventListener("contextmenu",t,!0),window.removeEventListener("resize",o),window.removeEventListener("scroll",o,!0),window.removeEventListener("keydown",n)}},[eP]),(0,l.useEffect)(()=>{let e=e=>{let t=eC.current;eL.current=!!(null!==t&&e.target instanceof Node)&&t.contains(e.target)},t=e=>{var t;!(!eL.current||!(!e.altKey&&(e.ctrlKey||e.metaKey)&&"a"===e.key.toLowerCase())||(t=e.target)instanceof HTMLElement&&t.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]'))&&tf()&&(e.preventDefault(),e.stopPropagation(),eN.current=!0,eH(null))};return window.addEventListener("pointerdown",e,!0),window.addEventListener("keydown",t),()=>{window.removeEventListener("pointerdown",e,!0),window.removeEventListener("keydown",t)}},[tf]),(0,l.useEffect)(()=>{if(!t){eA(null);return}let e=eS.current??function(){if("undefined"==typeof Worker)return null;try{return new Worker(n.tu(new URL(n.p+n.u(4647),n.b)),{type:void 0})}catch{return null}}();if(eS.current=e,!e)return;let o=e_.current+1;e_.current=o;let r=e=>{let t=e.data;t.id===e_.current&&"success"===t.type&&"tokens"in t&&eA(t.tokens)},i=t=>{t.preventDefault(),eA(null),e.terminate(),eS.current===e&&(eS.current=null)};e.addEventListener("message",r),e.addEventListener("error",i);try{e.postMessage({type:"highlight",id:o,code:t,fileName:a,...eb?{desktopSemanticColors:!0}:{}})}catch{e.removeEventListener("message",r),e.removeEventListener("error",i),e.terminate(),eS.current===e&&(eS.current=null);return}return()=>{e.removeEventListener("message",r),e.removeEventListener("error",i)}},[t,a,eb]),(0,l.useEffect)(()=>()=>{eS.current?.terminate(),eS.current=null,H()},[]),(0,l.useEffect)(()=>{H()},[t,s]);let tx=(0,l.useCallback)(e=>{let t=eC.current;if(!t)return;let n=U(t,eT,e3),o=window.getSelection?.();ez.current=o&&o.rangeCount>0&&!o.isCollapsed?o.getRangeAt(0).cloneRange():null,e.preventDefault(),e.stopPropagation(),eH(function(e,t){let n=Number.isFinite(e.clientX)?e.clientX:8,o=Number.isFinite(e.clientY)?e.clientY:8;return{x:Math.min(Math.max(8,n),Math.max(8,window.innerWidth-176-8)),y:Math.min(Math.max(8,o),Math.max(8,window.innerHeight-120-8)),selection:t}}(e,n))},[eT,e3]),tw=(0,l.useCallback)(()=>{eN.current=!1,H()},[]),ty=(0,l.useCallback)(()=>{e2(e=>0===e9.length?0:(e+1)%e9.length)},[e9.length]),tk=(0,l.useCallback)(()=>{e2(e=>0===e9.length?0:(e-1+e9.length)%e9.length)},[e9.length]),tC=(0,l.useCallback)(()=>{B.oJ.getState().closeSearch(),eX(!0)},[]);(0,R.K)("file",!0===eh,{setQuery:e=>{eJ(e),e2(0),eX(e.trim().length>0)},moveMatch:e=>1===e?ty():tk(),clear:()=>{eJ(""),eX(!1)}},e7!==e6?{phase:"debouncing",navigableTotal:0,totalMatches:0,activeIndex:-1,truncated:!1}:(0,R.V)(e6,e9.length,e1));let tE=async()=>{eP?.selection&&(await (0,u.v)(eP.selection.selectedText),eH(null))},tS=async()=>{await (0,u.v)(t),eH(null)},t_=async()=>{if(eP?.selection&&m)try{await m({selectedText:eP.selection.selectedText,startLine:eP.selection.startLine,endLine:eP.selection.endLine})}finally{let e=ez.current,t=window.getSelection?.();e&&t&&(t.removeAllRanges(),t.addRange(e),function(e){let t=globalThis,n=t.CSS?.highlights,o=t.Highlight;if(!n||"function"!=typeof o||"undefined"==typeof document)return;let r=document.getElementById($);r||((r=document.createElement("style")).id=$,document.head.appendChild(r)),r.textContent!==P&&(r.textContent=P),n.set(D,new o(e.cloneRange()))}(e)),ez.current=null,eH(null)}},tI=`calc(${tn}ch + 14px)`,tM=tp.getVirtualItems(),tN=tM.length>0?tM:Array.from({length:Math.min(e3.length,21)},(e,t)=>({index:t,key:`fallback-${t}`,start:t*ek})),tL=(0,l.useMemo)(()=>{if(!e5)return[];let e=eF?.contextId,t=!1,n=e8.flatMap(n=>V(n)?[]:n.contextId===e?eF?(t=!0,[{id:`composer-${eF.contextId}`,afterLineNumber:x(eF),item:eF,composer:!0,portalComposer:!0}]):[]:[{id:`comment-${n.contextId}`,afterLineNumber:x(n),item:n,composer:!(0,f.t_)(n)}]);return eF&&!t&&n.push({id:`composer-${eF.contextId}`,afterLineNumber:x(eF),item:eF,composer:!0,portalComposer:!0}),n.sort((e,t)=>e.afterLineNumber-t.afterLineNumber)},[e5,eF,e8]),tB=(0,l.useMemo)(()=>{let e=tL.map(e=>({kind:"comment",...e}));return ef&&e.push({kind:"review-comment",id:`review-comment-${ef.id}`,afterLineNumber:Math.max(1,Math.min(e3.length,ef.endLine)),comment:ef,path:s??a}),e.sort((e,t)=>e.afterLineNumber-t.afterLineNumber)},[a,s,tL,e3.length,ef]),tR=(0,l.useMemo)(()=>{let e=new Map,t=tB.length;return tB.forEach((n,o)=>{e.set(n.id,t-o)}),e},[tB]),tO=(0,l.useMemo)(()=>{let e=new Map;for(let t of tB){let n=e.get(t.afterLineNumber);n?n.push(t):e.set(t.afterLineNumber,[t])}return e},[tB]),[tT,tj]=(0,l.useState)({});(0,l.useEffect)(()=>{tj(e=>{let t={};for(let n of tB){let o=e[n.id];void 0!==o&&(t[n.id]=o)}let n=Object.keys(e),o=Object.keys(t);if(n.length!==o.length)return t;for(let n of o)if(e[n]!==t[n])return t;return e})},[tB]);let tA=(0,l.useCallback)((e,t)=>{tj(n=>n[e]===t?n:{...n,[e]:t})},[]);(0,l.useLayoutEffect)(()=>{tv()},[tT,tB,tv]);let tD=(0,l.useCallback)(e=>{if(Q?.(!1),"large"!==en){eq(null),eU(null),eK(null);return}eq(e),e||(eU(null),eK(null))},[Q,en]),t$=(0,l.useCallback)(e=>{eq(e),eQ.current-=1,eK({token:eQ.current,contextId:e.contextId})},[]),tP=(0,l.useCallback)(e=>{O?.(e)},[O]),tH={...(0,i.cC)(ev),"--code-line-number-width":tI,"--code-content-min-width":`calc(var(--code-line-number-width) + ${to}ch)`,"--code-view-overlay-right-inset":d};return(0,o.jsxs)(o.Fragment,{children:[(0,o.jsx)("style",{children:`
        .code-view {
          --code-line-height: ${ek}px;
          --code-view-background: var(--bg_default_primary);
          background: var(--code-view-background);
          container-type: inline-size;
          font-size: var(--mavis-code-block-font-size, 12px);
          font-weight: 400;
          tab-size: 4;
        }
        .code-view-spacer {
          position: relative;
          width: max(100%, var(--code-content-min-width));
          min-width: max(100%, var(--code-content-min-width));
        }
        .code-view-row {
          position: absolute;
          left: 0;
          display: block;
          width: max-content;
          min-width: 100%;
          height: auto;
          white-space: pre;
        }
        .code-view[data-line-wrap='true'] .code-view-spacer {
          width: 100%;
          min-width: 100%;
        }
        .code-view[data-line-wrap='true'] .code-view-row {
          width: 100%;
          white-space: normal;
        }
        .code-view-line-main {
          display: flex;
          min-width: 0;
          min-height: var(--code-line-height);
          line-height: var(--code-line-height);
          align-items: flex-start;
        }
        .code-view[data-line-wrap='true'] .code-view-line-main {
          display: grid;
          width: 100%;
          grid-template-columns: var(--code-line-number-width) minmax(0, 1fr);
          align-items: start;
          min-height: var(--code-line-height);
          line-height: var(--code-line-height);
          white-space: normal;
        }
        .code-view-line-body {
          display: flex;
          flex: 1 1 auto;
          min-width: 0;
          flex-direction: column;
        }
        .code-view[data-line-wrap='true'] .code-view-line-body {
          grid-column: 2;
        }
        .code-view-row[data-focus-highlight='true'] .code-view-line-number,
        .code-view-row[data-focus-highlight='true'] .code-view-line-content {
          animation: code-view-focus-flash 1.8s ease-in-out;
        }
        @keyframes code-view-focus-flash {
          0% { background-color: transparent; }
          22% {
            background-color: color-mix(in srgb, var(--text_default_accent) 16%, transparent);
          }
          50% {
            background-color: color-mix(in srgb, var(--text_default_accent) 2.5%, transparent);
          }
          72% {
            background-color: color-mix(in srgb, var(--text_default_accent) 10%, transparent);
          }
          100% { background-color: transparent; }
        }
        @media (prefers-reduced-motion: reduce) {
          :root
            .code-view-row[data-focus-highlight='true'] .code-view-line-number,
          :root
            .code-view-row[data-focus-highlight='true'] .code-view-line-content {
            animation: none;
          }
        }
        .code-view-line-number {
          position: sticky;
          left: 0;
          z-index: 1;
          flex: 0 0 var(--code-line-number-width);
          width: var(--code-line-number-width);
          box-sizing: border-box;
          padding-left: 6px;
          padding-right: 8px;
          text-align: right;
          color: var(--text_default_tertiary);
          background: var(--code-view-background);
          user-select: none;
        }
        .code-view-line-number::selection {
          background: transparent;
        }
        .code-view-line-content {
          display: inline-block;
          flex: 1 0 auto;
          white-space: pre;
          color: var(--code-theme-default);
        }
        .code-view[data-line-wrap='true'] .code-view-line-content {
          display: block;
          width: 100%;
          min-width: 0;
          white-space: pre-wrap;
          overflow-wrap: anywhere;
          word-break: normal;
        }
        .code-view[data-line-wrap='true'] .code-token {
          white-space: inherit !important;
        }
        .code-view .code-token {
          background-color: transparent !important;
          font-style: var(--shiki-light-font-style, normal);
          font-weight: var(--shiki-light-font-weight, normal);
          text-decoration: var(--shiki-light-text-decoration, none);
        }
        .dark .code-view .code-token {
          color: var(--shiki-dark, var(--code-theme-default)) !important;
          font-style: var(
            --shiki-dark-font-style,
            var(--shiki-light-font-style, normal)
          );
          font-weight: var(
            --shiki-dark-font-weight,
            var(--shiki-light-font-weight, normal)
          );
          text-decoration: var(
            --shiki-dark-text-decoration,
            var(--shiki-light-text-decoration, none)
          );
        }
        .code-view::-webkit-scrollbar {
          width: 8px;
          height: 8px;
        }
        .code-view::-webkit-scrollbar-track {
          background: transparent;
        }
        .code-view::-webkit-scrollbar-thumb {
          background: transparent;
          border-radius: 4px;
          transition: background 0.16s ease;
        }
        .code-view.is-scrolling::-webkit-scrollbar-thumb {
          background: rgba(138, 134, 152, 0.18);
        }
        .code-view.is-scrolling::-webkit-scrollbar-thumb:hover {
          background: rgba(138, 134, 152, 0.26);
        }
      `}),(0,o.jsxs)("div",{className:"relative h-full w-full min-w-0","data-app-shortcut-priority":eg?"file-preview":"text-editor",children:[(0,o.jsx)("div",{ref:eC,className:`code-view mavis-desktop-typography-fixed relative h-full w-full min-w-0 font-mono ${e4?"overflow-y-auto overflow-x-hidden":"overflow-auto"} ${eR?"is-scrolling":""}`,"data-line-wrap":e4?"true":"false",style:tH,onContextMenu:tx,onPointerDownCapture:tw,children:(0,o.jsx)("div",{className:"code-view-spacer",style:{height:`${tp.getTotalSize()}px`},children:tN.map(e=>{let n=e.index,r=n+1,i=null!==eD&&void 0!==ts&&void 0!==tc&&r>=ts&&r<=tc,a=ej?.length===e3.length?ej[n]:void 0,l=tt.get(n)??[];return(0,o.jsxs)("div",{"data-index":n,"data-line":r,"data-focus-highlight":i?"true":void 0,"data-focus-highlight-key":i?eD:void 0,className:"code-view-row",ref:eT.rowRef(n),style:{transform:`translateY(${e.start}px)`,...e4?{boxSizing:"border-box",paddingRight:d}:{}},children:[(0,o.jsxs)("div",{className:"code-view-line-main",children:[(0,o.jsx)("span",{className:"code-view-line-number",children:n+1}),(0,o.jsx)("div",{className:"code-view-line-body",children:(0,o.jsx)("span",{className:"code-view-line-content",ref:eT.contentRef(n),children:a?function(e){let t=arguments.length>1&&void 0!==arguments[1]?arguments[1]:[],n=arguments.length>2?arguments[2]:void 0,r=0,i=0;return e.map((e,a)=>{let l=r;for(r+=e.content.length;i<t.length;){let e=t[i];if(!e||e.end>l)break;i+=1}let s=i;for(;s<t.length;){let e=t[s];if(!e||e.start>=r)break;s+=1}let c=t.slice(i,s);return(0,o.jsx)("span",{className:"code-token",style:function(e){if(e.htmlStyle)return e.htmlStyle;let t={};return e.color&&(t.color=e.color),e.bgColor&&(t.backgroundColor=e.bgColor),Object.keys(t).length>0?t:void 0}(e),children:z(e.content,l,c,n)},`${e.offset}:${a}`)})}(a,l,te):z(e3[n]??"",0,l,te)})})]}),tO.get(r)?.map(e=>"edit-review"===e.kind?o.jsx(X,{block:e,zIndex:tR.get(e.id),content:t,onAccept:Y,onReject:J,onRemoveComment:K,onHeightChange:tA},e.id):"review-comment"===e.kind?o.jsx(k,{block:e,zIndex:tR.get(e.id),onHandle:ep,onHeightChange:tA},e.id):o.jsx(w,{block:e,zIndex:tR.get(e.id),onSave:y,onEdit:t$,onDelete:K,onComposerHostChange:eU,onHeightChange:tA},e.id))??null]},e.key)})})}),eg?null:(0,o.jsx)(h.j,{hostRef:eC,isOpen:eG,query:eY,matchCount:e9.length,currentIndex:e1,testIdPrefix:"code-view",rightInset:d,onOpen:tC,onClose:()=>eX(!1),onQueryChange:eJ,onNext:ty,onPrevious:tk})]}),(0,o.jsx)(G,{refEl:eE,contextMenu:eP,canAddToChat:!!m,onCopy:()=>void tE(),onCopyAll:()=>void tS(),onAddToChat:()=>void t_()}),(0,o.jsx)(p.k4,{hostRef:eC,fileName:a,filePath:s,sourceLabel:"code-view",onAddComment:y,onSendComment:tP,onRemoveComment:K,commentItems:e8,openEditRequest:eV??es,commentVariant:en,editComposerVariant:"large",keepComposerOpenOnSubmit:!1,showCommentAnchors:eo,showCommentHighlights:er,commentHighlightNames:ei,selectionSurface:ea,composerPlacement:e5?"inline":"floating",getInlineComposerHost:()=>eW,onOpenComposerChange:tD,renderComposer:e5?e=>{let{item:t,onSubmit:n,onSend:r,onCancel:i,onDelete:a,testIdPrefix:l}=e;return(0,o.jsx)(v.O,{mode:"composer",startLine:Number(t.attributes.startLine||x(t)),endLine:x(t),value:t.feedback,onSubmit:n,...r?{onSend:r}:{},onCancel:i,...a?{onDelete:a}:{},submitOnOutsideClick:!0,testIdPrefix:l})}:void 0,getSelectionMetadata:()=>{let e=eC.current,t=e?U(e,eT,e3):null;return{targetPath:t?`${s||a}:${t.startLine}-${t.endLine}`:s||a,attributes:t?{startLine:String(t.startLine),endLine:String(t.endLine),...void 0===t.startColumn?{}:{startColumn:String(t.startColumn)},...void 0===t.endColumn?{}:{endColumn:String(t.endColumn)}}:void 0}},testIdPrefix:"code-text-selection"})]})}function G(e){let{refEl:t,contextMenu:n,canAddToChat:r,onCopy:i,onCopyAll:a,onAddToChat:l}=e;if(!n||"undefined"==typeof document)return null;let c=null!==n.selection,u="block w-full rounded-lg px-3 py-1.5 text-left text-text_default_primary transition-colors hover:bg-bg_interaction_tertiary_hover disabled:cursor-not-allowed disabled:text-text_default_tertiary disabled:hover:bg-transparent";return(0,s.createPortal)((0,o.jsxs)("div",{ref:e=>{t.current=e},role:"menu","data-testid":"code-selection-context-menu",className:"mavis-file-context-menu desktop-text-ui-body fixed z-[100] w-44 rounded-[12px] border-[0.5px] border-border_default bg-bg_grouped_secondary_elevated p-1 text-sm text-text_default_primary shadow-[0_0_20px_rgba(10,10,10,0.08)]",style:{left:n.x,top:n.y},onClick:e=>e.stopPropagation(),onContextMenu:e=>e.preventDefault(),children:[c&&(0,o.jsx)("button",{type:"button",role:"menuitem","data-testid":"code-selection-context-menu-copy",className:u,onClick:i,children:(0,d.t)("common.copy")}),(0,o.jsx)("button",{type:"button",role:"menuitem","data-testid":"code-selection-context-menu-copy-all",className:u,onClick:a,children:(0,d.t)("common.copy_all")}),c&&(0,o.jsx)("button",{type:"button",role:"menuitem","data-testid":"code-selection-context-menu-add-to-chat",disabled:!r,className:u,onClick:l,children:(0,d.t)("file_panel.add_to_chat")})]}),document.body)}function X(e){let{block:t,zIndex:n,content:r,onAccept:i,onReject:a,onRemoveComment:s,onHeightChange:c}=e,[u,m]=(0,l.useState)(null),f=(0,l.useRef)(null);(0,l.useEffect)(()=>{m(null)},[t.id]),(0,l.useLayoutEffect)(()=>{let e=f.current;if(!e)return;let n=()=>{let n=Math.ceil(e.getBoundingClientRect().height||e.offsetHeight||260);n>0&&c(t.id,n)};if(n(),"undefined"==typeof ResizeObserver)return;let o=new ResizeObserver(n);return o.observe(e),()=>o.disconnect()},[t.id,c]);let p=(0,l.useCallback)(()=>{if(i){i(t.item.contextId);return}s?.(t.item.contextId)},[t.item.contextId,i,s]),h=(0,l.useCallback)(async()=>{if(a){m("reject");try{await a(t.item.contextId,function(e,t){let n=e.split("\n"),o=Math.max(0,Math.min(n.length,t.startLine-1)),r=Math.max(0,t.endLine-t.startLine+1),i=t.text.length>0?t.text.split("\n"):[];return n.splice(o,r,...i),n.join("\n")}(r,t.replacement))}finally{m(null)}}},[t.item.contextId,t.replacement,r,a,s]);return(0,o.jsx)("div",{ref:f,className:"code-view-inline-comment pointer-events-none box-border w-full basis-full","data-testid":`code-text-selection-edit-review-${t.item.contextId}`,style:void 0!==n?{position:"relative",zIndex:n}:void 0,children:(0,o.jsx)("div",{className:"box-border",style:{width:"100%",paddingLeft:"calc(var(--code-line-number-width) + 16px)",paddingRight:16,paddingTop:8,paddingBottom:12},children:(0,o.jsxs)("div",{className:"pointer-events-auto overflow-hidden rounded-2xl border-[0.5px] border-border_default bg-bg_default_primary shadow-[0_10px_24px_rgba(0,0,0,0.06)]",children:[(0,o.jsxs)("div",{className:"border-b-[0.5px] border-border_default px-4 py-3",children:[(0,o.jsx)("div",{className:"desktop-text-ui-small-strong mb-2 text-[12px] font-medium text-text_default_secondary",children:(0,d.t)("file_panel.edit_review_title")}),(0,o.jsxs)("div",{className:"overflow-hidden rounded-xl border-[0.5px] border-border_default bg-bg_grouped_secondary/50",children:[(0,o.jsxs)("div",{className:"border-l-4 border-l-text_status_error bg-red-500/10 px-4 py-3",children:[(0,o.jsx)("div",{className:"desktop-text-ui-assist mb-2 inline-flex rounded-full bg-red-500/15 px-2 py-0.5 text-[11px] font-medium text-text_status_error",children:(0,d.t)("file_panel.edit_review_before")}),(0,o.jsx)("div",{className:"desktop-text-code-diff whitespace-pre-wrap break-words font-mono text-[13px] leading-6 text-text_default_primary",children:t.beforeText})]}),(0,o.jsxs)("div",{className:"border-l-4 border-l-text_status_success bg-green-500/10 px-4 py-3",children:[(0,o.jsx)("div",{className:"desktop-text-ui-assist mb-2 inline-flex rounded-full bg-green-500/15 px-2 py-0.5 text-[11px] font-medium text-text_status_success",children:(0,d.t)("file_panel.edit_review_after")}),(0,o.jsx)("div",{className:"desktop-text-code-diff whitespace-pre-wrap break-words font-mono text-[13px] leading-6 text-text_default_primary",children:t.afterText})]})]})]}),(0,o.jsxs)("div",{className:"flex justify-end gap-2 px-4 py-3",children:[(0,o.jsx)("button",{type:"button","data-testid":`code-text-selection-edit-review-reject-${t.item.contextId}`,className:"desktop-text-ui-body-strong rounded-lg border border-border_default px-4 py-1.5 text-sm text-text_status_error transition-colors hover:bg-bg_interaction_tertiary_hover disabled:opacity-50",disabled:null!==u,onClick:()=>void h(),children:(0,d.t)("file_panel.edit_review_reject")}),(0,o.jsx)("button",{type:"button","data-testid":`code-text-selection-edit-review-accept-${t.item.contextId}`,className:"desktop-text-ui-body-strong rounded-lg border border-border_default px-4 py-1.5 text-sm text-text_status_success transition-colors hover:bg-bg_interaction_tertiary_hover",disabled:null!==u,onClick:p,children:(0,d.t)("file_panel.edit_review_accept")})]})]})})})}},79707:function(e,t,n){"use strict";n.d(t,{s:function(){return d},z:function(){return c}});var o=n(27573),r=n(7653),i=n(51904),a=n(82875),l=n(46855);let s=(0,r.lazy)(()=>Promise.all([n.e(83855),n.e(85902),n.e(45197),n.e(15696),n.e(93917)]).then(n.bind(n,50812)).then(e=>({default:e.MonacoTextPreview})));function c(e){if(e.length>2097152)return!0;let t=0,n=1;for(;t<e.length;){let o=e.indexOf("\n",t);if((-1===o?e.length:o)-t>1e4)return!0;if(-1===o)break;if(++n>1e5)return!0;t=o+1}return!1}function d(e){let{content:t,sizeBytes:n,partial:d,children:u,...m}=e,f=(0,r.useMemo)(()=>d?"monaco":(0,a.wk)(t,n)?"unsupported":c(t)?"monaco":"normal",[t,n,d]);return"normal"===f?u:"unsupported"===f?(0,o.jsx)(l.D,{fileName:m.fileName??"",error:(0,a.ws)()}):(0,o.jsx)(r.Suspense,{fallback:(0,o.jsx)("div",{role:"status",className:"desktop-text-ui-small p-3 text-text_default_secondary",children:(0,i.t)("file_viewer.loading")}),children:(0,o.jsx)(s,{content:t,...d?{partial:d}:{},...m})})}},56426:function(e,t,n){"use strict";n.d(t,{AF:function(){return c},B$:function(){return b},DZ:function(){return h},Nz:function(){return u},Z9:function(){return m},bi:function(){return p},rp:function(){return r},xk:function(){return d}});var o=n(7653);let r=8,i=null,a=0,l=new Set;function s(){for(let e of(a+=1,[...l]))e()}function c(e){return i=e,s(),()=>{i===e&&(i=null,s())}}function d(){s()}function u(){let e=i?.()??null;return e?.isConnected?e:null}function m(){let e=u();if(!e||e.hidden)return null;let t=e.getBoundingClientRect();return t.width>0&&t.height>0?t:null}function f(e){return l.add(e),()=>l.delete(e)}function p(){return(0,o.useSyncExternalStore)(f,()=>a,()=>0)}function h(e){return f(e)}function g(e,t){return e.left<t.right&&t.left<e.left+e.width&&e.top<t.bottom&&t.top<e.top+e.height}function v(e,t){return{left:e.left-t,top:e.top-t,right:e.right+t,bottom:e.bottom+t}}function b(e,t,n,o){let i=arguments.length>4&&void 0!==arguments[4]?arguments[4]:m(),a={left:e.left,top:e.top};if(!i)return a;let l=u();if(n&&l?.contains(n))return a;let s=v(i,r);if(!g(e,s))return a;let c=[s];o&&o.right>o.left&&o.bottom>o.top&&c.push(v(o,4));let d=n=>Math.min(Math.max(n,t.left),Math.max(t.left,t.right-e.width)),f=n=>Math.min(Math.max(n,t.top),Math.max(t.top,t.bottom-e.height)),p=[e.top],h=[e.left];for(let t of c)p.push(t.top-e.height,t.bottom),h.push(t.left-e.width,t.right);let b=null,x=Number.POSITIVE_INFINITY;for(let n of p)for(let o of h){let r={left:d(o),top:f(n)};if(r.left<t.left||r.left+e.width>t.right||r.top<t.top||r.top+e.height>t.bottom)continue;let i={...e,...r};if(c.some(e=>g(i,e)))continue;let a=Math.hypot(r.left-e.left,r.top-e.top);a<x&&(b=r,x=a)}return b??a}},362:function(e,t,n){"use strict";n.d(t,{D5:function(){return f},Xv:function(){return d},l:function(){return u}});var o=n(27573),r=n(7653),i=n(3458),a=n(42350),l=n(9813),s=n(56426),c=n(51904);let d=8;function u(e){let{anchorRect:t,releasePointAlignment:n="end",releasePointX:l,columnBounds:s=null,selectionBottom:d,bottomInset:u=0,onAdd:m,alternativeLabel:p,alternativeIcon:h,onAlternativeAdd:g,testId:v,host:b=null,overlayMode:x="contained"}=e,w=(0,r.useRef)(null),y=(0,r.useRef)(null),[k,C]=(0,r.useState)(120),[E,S]=(0,r.useState)(void 0),[_,I]=(0,r.useState)(0),M=!!g;(0,r.useLayoutEffect)(()=>{let e=w.current;if(!e)return;let t=()=>{let t=e.getBoundingClientRect(),n=Math.ceil(t.width);if(n>0&&C(e=>e===n?e:n),!M){S(e=>void 0===e?e:void 0);return}let o=y.current?.getBoundingClientRect();if(o&&o.width>0){let e=Math.round(o.left-t.left+.75*o.width);S(t=>t===e?t:e)}},n=()=>{t(),I(e=>e+1)};t(),window.addEventListener("resize",n,{passive:!0});let o="undefined"==typeof ResizeObserver?null:new ResizeObserver(n);return o?.observe(e),b&&o?.observe(b),()=>{window.removeEventListener("resize",n),o?.disconnect()}},[M,b]);let N=M?E??3*k/8:void 0,L=(0,r.useMemo)(()=>f(t,b,k,d,u,n,l,x,g?38:32,s,N),[t,u,k,s,b,_,g,x,N,n,l,d]);if("undefined"==typeof document)return null;let B="floating"===x?document.body:b??document.body,R=g?a.sGc:a.rDX;return(0,i.createPortal)((0,o.jsxs)("div",{ref:w,style:L,"data-chat-selection-ui":"true",className:g?"mavis-chat-selection-toolbar inline-flex h-[38px] items-center rounded-xl border border-border_default bg-bg_grouped_secondary_elevated px-0.5 shadow-[0_0_20px_var(--shadow_default)] [-webkit-app-region:no-drag]":"desktop-text-ui-small-strong inline-flex items-center rounded-lg bg-bg_grouped_secondary_elevated [-webkit-app-region:no-drag]",children:[(0,o.jsxs)("button",{ref:y,type:"button","aria-keyshortcuts":"Tab","data-chat-selection-ui":"true","data-chat-selection-add-button":"true","data-testid":v??"chat-selection-add-button",onMouseDown:e=>e.preventDefault(),onClick:e=>{e.preventDefault(),e.stopPropagation(),m()},className:g?"inline-flex h-[33px] w-max shrink-0 items-center gap-1 legacy-typography:gap-1.5 whitespace-nowrap rounded-lg border-none bg-transparent p-1.5 desktop-text-ui-body legacy-typography:text-sm legacy-typography:font-normal legacy-typography:leading-5 text-text_default_primary transition-colors hover:bg-bg_interaction_tertiary_hover":"mavis-chat-selection-single-action inline-flex h-8 w-max shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[10px] border border-border_default bg-bg_grouped_secondary_elevated px-3 text-[13px] font-medium leading-none text-text_default_primary shadow-[0_0_20px_var(--shadow_default)] transition-colors hover:bg-bg_grouped_tertiary",children:[(0,o.jsx)(R,{size:g?20:18,className:"shrink-0 text-icon_default_secondary"}),(0,o.jsx)("span",{"data-testid":"chat-selection-add-label",className:"shrink-0 whitespace-nowrap bg-transparent",children:(0,c.t)(g?"sidechat.to_task":"chat_selection.add_to_chat")})]}),g&&(0,o.jsxs)(o.Fragment,{children:[(0,o.jsx)("span",{"aria-hidden":"true",className:"h-4 w-px shrink-0 bg-border_default"}),(0,o.jsxs)("button",{type:"button","data-chat-selection-ui":"true",onMouseDown:e=>e.preventDefault(),onClick:e=>{e.preventDefault(),e.stopPropagation(),g()},className:"inline-flex h-[33px] w-max shrink-0 items-center gap-1 legacy-typography:gap-1.5 whitespace-nowrap rounded-lg border-none bg-transparent p-1.5 desktop-text-ui-body legacy-typography:text-sm legacy-typography:font-normal legacy-typography:leading-5 text-text_default_primary transition-colors hover:bg-bg_interaction_tertiary_hover",children:[h??(0,o.jsx)(a.kTp,{size:20,className:"shrink-0 text-icon_default_secondary"}),(0,o.jsx)("span",{children:p})]})]})]}),B)}function m(e,t,n,o,r){let i=(e,t,n)=>Math.min(Math.max(e,t),Math.max(t,n)),a=Math.min(t,16),l=r?i(e,r.left-(t-a),r.right-a):e;return i(l,n,o-t)}function f(e,t){let n=arguments.length>2&&void 0!==arguments[2]?arguments[2]:120,o=arguments.length>3&&void 0!==arguments[3]?arguments[3]:e.bottom,r=arguments.length>4&&void 0!==arguments[4]?arguments[4]:0,i=arguments.length>5&&void 0!==arguments[5]?arguments[5]:"end",a=arguments.length>6?arguments[6]:void 0,c=arguments.length>7&&void 0!==arguments[7]?arguments[7]:"contained",u=arguments.length>8&&void 0!==arguments[8]?arguments[8]:32,f=arguments.length>9&&void 0!==arguments[9]?arguments[9]:null,p=arguments.length>10?arguments[10]:void 0,h=window.innerWidth,g=window.innerHeight,v=t?.getBoundingClientRect()??null,b=p??n/2;if("floating"===c){let t=Math.max(8,e.top-u-d),o=v?Math.max(8,v.left+8):8,r=v?Math.min(h-8,v.right-8):h-8,i=m(void 0!==a?a-b:e.left,n,o,r,f);return{position:"fixed",top:`${Math.round(t)}px`,left:`${Math.round(i)}px`,zIndex:l.mu}}let x=v?Math.max(8,v.top+8):8,w=Math.max(0,r),y=v?Math.min(g-w-8,v.bottom-w-8):g-w-8,k=e.top-u-d,C=o+d,E=k>=x,S=C+u<=y,_=E?k:S?C:x,I=!E&&!S,M=void 0!==a?a-b:"start"===i?e.left:"center"===i?e.right-n/2:e.right-n,N=h-8;if(t&&v){let r=Math.max(8,v.left+8),i=Math.min(N,v.right-8),a=(0,s.B$)({left:m(M,n,r,i,f),top:_,width:n,height:u},{left:r,top:x,right:i,bottom:y},t,{left:e.left,top:e.top,right:e.right,bottom:Math.max(e.bottom,o)}),l=a.left;return _=a.top,{position:"absolute",top:`${Math.round(_-v.top+t.scrollTop)}px`,left:`${Math.round(l-v.left+t.scrollLeft)}px`,zIndex:6,visibility:I?"hidden":void 0,pointerEvents:I?"none":void 0}}let L=m(M,n,8,N,f);return{position:"fixed",top:`${Math.round(_)}px`,left:`${Math.round(L)}px`,zIndex:2147483645,visibility:I?"hidden":void 0,pointerEvents:I?"none":void 0}}},45734:function(e,t,n){"use strict";n.d(t,{p:function(){return s}});var o=n(59403),r=n(13049),i=n(9813),a=n(56426);let l=2*o.OQ.edit.inputRowPaddingY+o.OQ.edit.gap+o.OQ.edit.footerHeight+o.OQ.wrapper.padding.top+o.OQ.wrapper.padding.bottom+2*o.OQ.wrapper.borderWidth;function s(e,t,n){let s,c,d=arguments.length>3&&void 0!==arguments[3]?arguments[3]:0,u=arguments.length>4&&void 0!==arguments[4]?arguments[4]:null,m=window.innerWidth,f=window.innerHeight,p=function(){let e=o.OQ.input.lineHeight,t=e;if("undefined"!=typeof document){let n=Number.parseFloat(window.getComputedStyle(document.documentElement).getPropertyValue(`--mavis-line-height-${e}`));Number.isFinite(n)&&n>0&&(t=n)}return o.OQ.input.maxLines*t+l}(),h=n?.getBoundingClientRect()??null,g=o.OQ.width.viewportInset,v=o.OQ.placement.bottomInset,b=h?Math.max(h.left+g,g):g,x=h?Math.min(h.right-g,m-g):m-g,w=Math.max(0,x-b),y=Math.min(o.OQ.width.max,Math.max(o.OQ.width.min,w)),k="large"===t?o.OQ.edit.height:o.OQ.create.height;if(u){let t=Math.min(Math.max(u.left,b),Math.max(b,x-y)),n=u.bottom<=e.top,r=e=>({position:"fixed",bottom:`${Math.round(e)}px`,left:`${Math.round(t)}px`,width:`${y}px`,zIndex:i.gm});if(n&&u.bottom-p>=8)return r(Math.max(8,f-u.bottom));let a=n?u.bottom-k:u.bottom+o.OQ.placement.anchorGap;return a>Math.max(8,f-8-p)?r(8):{position:"fixed",top:`${Math.round(Math.max(a,8))}px`,left:`${Math.round(t)}px`,width:`${y}px`,zIndex:i.gm}}s=Math.max(s=e.left+y<=x?e.left:x-y,b);let C=h?Math.max(h.top+v,v):v,E=h?Math.max(C,Math.min(h.bottom-Math.max(0,d)-v,f-v)):f-v,S=e.bottom+o.OQ.placement.anchorGap,_="small"===t?r.n9.size:0,I=e.top-o.OQ.placement.anchorGap-k-_,M=Math.max(C,E-p);return(c="small"===t?Math.min(Math.max(I,C),M):S+p<=E?S:I>=C?I:Math.min(Math.max(S,C),M),{left:s,top:c}=(0,a.B$)({left:s,top:c,width:y,height:k},{left:b,top:C,right:x,bottom:E},n,e),n&&h)?{position:"absolute",top:`${Math.round(c-h.top+n.scrollTop)}px`,left:`${Math.round(s-h.left+n.scrollLeft)}px`,width:`${y}px`,zIndex:i.Qv}:{position:"fixed",top:`${Math.round(c)}px`,left:`${Math.round(s)}px`,width:`${y}px`,zIndex:2147483646}}},92887:function(e,t,n){"use strict";n.d(t,{O:function(){return N}});var o=n(27573),r=n(7653),i=n(57987),a=n(51904),l=n(58291),s=n(24877),c=n(12130),d=n(3458),u=n(40016),m=n(51096);let f=u.E2.configure(u.z7);function p(e,t,n){let o=t,r=n;for(;o<r&&/\s/.test(e[o]??"");)o++;for(;r>o&&/\s/.test(e[r-1]??"");)r--;"|"===e[o]&&o++;let i=[],a=o;for(let t=o;t<r;t++){if("\\"===e[t]){t++;continue}"|"===e[t]&&(i.push({from:a,to:t}),a=t+1)}return a<r&&i.push({from:a,to:r}),i}let h=new Set(["EmphasisMark","StrikethroughMark","CodeMark","CodeInfo","LinkMark","LinkLabel","LinkTitle","HeaderMark","QuoteMark","ListMark","TaskMarker","HTMLTag","Comment","ProcessingInstruction"]);function g(e){let t=f.parse(e),n=t.topNode,o=[],r=[],i=new Map;t.iterate({enter(t){let{name:n,from:a,to:l}=t;if(("HTMLBlock"===n||"HTMLTag"===n)&&o.push({from:a,to:l}),"Entity"===n){let t=e.slice(a,l),n=i.get(t);if(void 0===n){let e=(0,m.Bm)(t).childNodes[0];n=e&&"value"in e?e.value:t,i.set(t,n)}r.push({from:a,to:l,text:n})}else if("HardBreak"===n)r.push({from:a,to:l,text:"\n"});else if("Escape"===n)r.push({from:a,to:a+1});else if(h.has(n)||"Image"===n||"URL"===n&&t.node.parent?.name==="Link")return r.push({from:a,to:l}),!1}});let a=function(e,t){let n=new Map;if(t.length<2)return n;let o=0,r=[],i=t.map(t=>{let{from:n,to:i}=t;return r.push(o),o+=i-n+1,e.slice(n,i)}).join("\n");if(!i.includes("</"))return n;function a(e){let n=0,o=r.length;for(;n<o;){let t=n+o>>>1;(r[t]??1/0)<=e?n=t+1:o=t}let i=Math.max(n-1,0);return(t[i]?.from??0)+e-(r[i]??0)}let l=[...(0,m.Bm)(i,{sourceCodeLocationInfo:!0}).childNodes];for(;l.length;){let e=l.pop();if(!e||!("tagName"in e))continue;for(let t of e.childNodes)l.push(t);let t=e.sourceCodeLocation;t?.startTag&&t.endTag&&n.set(a(t.startOffset),a(t.endOffset))}return n}(e,o),l=0,s=[],c=[],d=[];for(let t=n.firstChild;t;t=t.nextSibling){for(;l<o.length&&(o[l]?.from??1/0)<t.from;)l++;let n=t.to,r=t.from;for(;l<o.length&&(o[l]?.from??1/0)<n;){let t=o[l++];if(!t)break;for(let o of e.slice(t.from,t.to).matchAll(/</g))n=Math.max(n,a.get(t.from+o.index)??0)}if(n>t.to){for(;t.nextSibling&&t.nextSibling.from<n;)t=t.nextSibling;s.push({from:r,to:t.to});continue}if("LinkReference"===t.name){d.push(e.slice(t.from,t.to)),s.push({from:t.from,to:t.to,definition:!0});continue}if("Table"!==t.name){s.push({from:t.from,to:t.to});continue}let i=t.getChild("TableDelimiter");if(!i)continue;let u=p(e,i.from,i.to).map(t=>{let{from:n,to:o}=t,r=e.slice(n,o).trim();return r.endsWith(":")?r.startsWith(":")?"center":"right":r.startsWith(":")?"left":void 0});c.push({from:t.from,to:t.to});for(let e=t.firstChild;e;e=e.nextSibling){if("TableDelimiter"===e.name)continue;let t="TableHeader"===e.name;s.push({from:e.from,to:t?i.to:e.to,row:{header:t,align:u,contentEnd:e.to}})}}return{source:e,blocks:s,tables:c,definitions:d.join("\n"),hidden:r}}class v extends s.l9{constructor(e,t,n){super(),this.block=e,this.mount=t,this.unmount=n}get estimatedHeight(){return this.block.row?44:32}toDOM(){let e=document.createElement(this.block.row?"tr":"div");return e.dataset.markdownSourceFrom=String(this.block.from),e.dataset.markdownSourceTo=String(this.block.to),this.block.row&&(e.setAttribute("role","row"),e.className="markdown-file-table-row"),this.mount(e,this.block),e}destroy(e){this.unmount(e)}}function b(e){let{block:t,model:n,originalOffset:r}=e,{source:a,definitions:l}=n,s=e=>l&&e.includes("[")?`${e}

${l}`:e;if(!t.row)return(0,o.jsx)(i.UG,{shiftHeading:0,children:s(a.slice(t.from,t.to))});let{align:c,header:d,contentEnd:u}=t.row,m=p(a,t.from,u),f=d?"th":"td";return c.map((e,t)=>{let n=m[t],l=n?a.slice(n.from,n.to).trim():"",c=/^[\p{L}\p{N} ,—-]*$/u.test(l)?l:(0,o.jsx)(i.UG,{shiftHeading:0,children:s(l)});return(0,o.jsx)(f,{role:d?"columnheader":"cell",style:{textAlign:e},"data-markdown-source-from":n?.from,"data-markdown-source-to":n?.to,"data-markdown-original-from":n&&r(n.from),"data-markdown-original-to":n&&r(n.to),children:c},t)})}function x(e){let{model:t,className:n,viewRef:i,onRender:a,originalOffset:l}=e,u=(0,r.useRef)(null),[m,f]=(0,r.useState)([]);return(0,r.useLayoutEffect)(()=>{if(!u.current)return;let e=new Map,n=!0,o=!1,r=()=>{o||(o=!0,queueMicrotask(()=>{o=!1,n&&f(Array.from(e,e=>{let[t,n]=e;return{host:t,block:n}}))}))},a="undefined"==typeof ResizeObserver?null:new ResizeObserver(()=>i.current?.requestMeasure()),d=(t,n)=>{t.dataset.markdownOriginalFrom=String(l(n.from)),t.dataset.markdownOriginalTo=String(l(n.to)),e.set(t,n),a?.observe(t),r()},m=t=>{e.delete(t),a?.unobserve(t),r()},p=t.tables.map(e=>{let{from:t,to:n}=e;return s.qm.create({tagName:"table",attributes:{role:"table",class:"markdown-file-table"}}).range(t,n)}),h=t.blocks.map(e=>s.p.replace({block:!0,widget:new v(e,d,m)}).range(e.from,e.to)),g=[c.yy.readOnly.of(!0),s.tk.editable.of(!1),s.tk.lineWrapping,s.tk.decorations.of(s.p.set(h,!0)),s.tk.blockWrappers.of(s.qm.set(p,!0))],b=i.current;if(b){let e=u.current.closest(".markdown-view-container"),n=e?.scrollTop??0;b.dispatch({changes:{from:0,to:b.state.doc.length,insert:t.source},effects:c.Py.reconfigure.of(g)}),e&&(e.scrollTop=n)}else i.current=new s.tk({parent:u.current,doc:t.source,extensions:g});return()=>{n=!1,a?.disconnect()}},[t,i,l]),(0,r.useLayoutEffect)(()=>()=>{i.current?.destroy(),i.current=null},[i]),(0,r.useLayoutEffect)(()=>{i.current?.requestMeasure(),a?.()},[m,a,i]),(0,o.jsx)("div",{ref:u,className:`markdown-file-viewport matrix-markdown ${n}`,children:m.filter(e=>{let{host:t}=e;return t.isConnected}).map(e=>{let{block:n,host:r}=e;return(0,d.createPortal)((0,o.jsx)(b,{block:n,model:t,originalOffset:l}),r,String(n.from))})})}var w=n(42483),y=n(75639),k=n(30335),C=n(5268),E=n(77575),S=n(34721),_=n(8770),I=n(15046),M=n(47482);function N(e){let t,{content:c,testId:d="markdown-view",className:u,fileName:m="Markdown preview",filePath:f,workspaceDir:h,onTextSelectionComment:v,onTextSelectionSend:b,onTextSelectionCommentRemove:N,textSelectionComments:L,textSelectionEditRequest:B,selectionSurface:R="previewer-content",overlayRightInset:O,sessionSearchActive:T}=e,{model:j,original:A}=function(e,t){let o=(0,r.useMemo)(()=>(0,w.kd)(e.replace(/\r\n?/g,"\n")),[e]),i=o.length>=65536&&"undefined"!=typeof Worker,a=(0,r.useMemo)(()=>i?null:g(o),[o,i]),[l,s]=(0,r.useState)(null);return((0,r.useEffect)(()=>{let r;if(i){try{(r=new Worker(n.tu(new URL(n.p+n.u(10166),n.b)),{type:void 0})).onmessage=n=>{s({model:n.data,file:t,original:e}),r?.terminate()},r.onerror=()=>{r?.terminate(),s({model:g(o),file:t,original:e})},r.postMessage(o)}catch{r?.terminate(),s({model:g(o),file:t,original:e})}return()=>{r&&(r.onmessage=null,r.onerror=null,r.terminate())}}},[o,i,e,t]),a||l?.file!==t)?{model:a,original:e}:l}(c,f??m),D=(0,r.useMemo)(()=>(function(e,t){if(e===t)return e=>e;let n=[],o=0,r=0,i=0;for(;r<t.length;){if(e[o]!==t[r]){for(;o<e.length&&/\s/.test(e.charAt(o));)o++;for(;r<t.length&&/\s/.test(t.charAt(r));)r++;o-r!==i&&(i=o-r,n.push({at:r,delta:i}))}o++,r++}return t=>{let o=0,r=n.length;for(;o<r;){let e=o+r>>>1;(n[e]?.at??1/0)<=t?o=e+1:r=e}return Math.min(e.length,t+(n[o-1]?.delta??0))}})(A,j?.source??A),[j,A]),$=j&&j.source.length<=4096&&j.source.split("\n",13).length<=12,P=(0,r.useMemo)(()=>(0,y.my)(f),[f]),H=(0,C.vL)(e=>e.fileLineWrapEnabled),z=(0,r.useRef)(null),F=(0,r.useRef)(null),[q,W]=(0,r.useState)(0),U=(0,r.useCallback)(()=>W(e=>e+1),[]),V=(0,r.useRef)();(0,r.useEffect)(()=>()=>V.current?.(),[j]);let K=(0,r.useMemo)(()=>({search:(e,t)=>(function(e,t,n){let o=t.trim().toLowerCase(),r=[],i=0;if(!o||!e)return{total:i,positions:r};let a=0;for(let t of e.blocks)if(!t.definition)for(let l of t.row?p(e.source,t.from,t.row.contentEnd).slice(0,t.row.align.length):[t]){for(;(e.hidden[a]?.to??1/0)<=l.from;)a++;let t=[],s=[],c=l.from;for(let n=a;n<e.hidden.length;n++){let o=e.hidden[n];if(!o||o.from>=l.to)break;o.from>c&&(t.push(e.source.slice(c,o.from)),s.push(c)),o.text&&(t.push(o.text),s.push(o.from)),c=Math.max(c,o.to)}t.push(e.source.slice(Math.min(c,l.to),l.to)),s.push(c);let d=t.join("").toLowerCase();for(let e=d.indexOf(o);e>=0;e=d.indexOf(o,e+o.length)){if(i<n){let n=e;for(let e=0;e<t.length;e++){let o=t[e]?.length??0;if(n<o){r.push((s[e]??c)+n);break}n-=o}}i++}}return{total:i,positions:r}})(j,e,t),reveal:(e,t)=>{V.current?.(),F.current&&z.current&&(V.current=function(e,t,n,o){let r=0,i=0,a=performance.now()+2e3;function l(){cancelAnimationFrame(r),t.removeEventListener("wheel",l),t.removeEventListener("pointerdown",l)}return t.addEventListener("wheel",l,{passive:!0}),t.addEventListener("pointerdown",l),function c(){if(!t.isConnected||performance.now()>a){l();return}let d=Array.from(t.querySelectorAll("[data-markdown-source-from]")).reverse().find(e=>Number(e.dataset.markdownSourceFrom)<=n&&n<Number(e.dataset.markdownSourceTo));if(d?.textContent){let e=o(),n=e&&d.contains(e.startContainer)?e.getBoundingClientRect():d.getBoundingClientRect(),r=t.getBoundingClientRect(),a=(n.top+n.bottom-r.top-r.bottom)/2;Math.abs(a)>2&&n.height<r.height?(t.scrollTop+=a,i=0):i||(i=performance.now())}else i=0,d||e.dispatch({effects:s.tk.scrollIntoView(n,{y:"center"})});!i||performance.now()-i<250?r=requestAnimationFrame(c):l()}(),l}(F.current,z.current,e,t))}}),[j]),Q=void 0!==T,G=(0,I.gr)({hostRef:z,contentKey:c,renderRevision:q,sessionSearchActive:T,documentSearch:$?void 0:K}),{setOpen:X}=G,Y=(0,r.useCallback)(()=>{E.oJ.getState().closeSearch(),X(!0)},[X]),J=Q?null:(0,o.jsx)(_.j,{hostRef:z,isOpen:G.open,query:G.query,matchCount:G.matchCount,currentIndex:G.activeIndex,testIdPrefix:"markdown-view",rightInset:O,onOpen:Y,onClose:()=>X(!1),onQueryChange:G.setQuery,onNext:G.next,onPrevious:G.previous}),Z=[H?"markdown-view-wrap":"markdown-view-nowrap",u].filter(Boolean).join(" "),ee=`markdown-view-container ${l.isWeb?"markdown-view-container--web":""} relative h-full min-w-0 bg-bg_default_primary text-text_default_primary ${H?"overflow-y-auto overflow-x-hidden":"overflow-auto"}`,et=O?{"--markdown-view-overlay-right-inset":O}:void 0;return t=(0,o.jsx)(y.Pk,{value:P,children:(0,o.jsxs)("div",{ref:z,className:ee,"data-app-shortcut-priority":Q?"file-preview":"text-editor","data-testid":d??void 0,"aria-busy":!j,style:et,children:[J,!j&&(0,o.jsx)("div",{role:"status",className:"desktop-text-ui-small text-text_default_tertiary",children:(0,a.t)("file_viewer.loading")}),$&&(0,o.jsx)(i.UG,{shiftHeading:0,className:Z,children:A}),j&&!$&&(0,o.jsx)(x,{model:j,className:Z,viewRef:F,onRender:G.open&&G.query.trim()?U:void 0,originalOffset:D}),(0,o.jsx)(S.k4,{hostRef:z,fileName:m,filePath:f,sourceLabel:"markdown-preview",onAddComment:v,onSendComment:b,onRemoveComment:N,commentItems:L,openEditRequest:B,commentVariant:"small",editComposerVariant:"large",selectionSurface:R,getSelectionMetadata:e=>(function(e,t,n,o,r,i){let a=(0,M.P)(e,o,r,i);if(!a)return{attributes:{}};let{startOffset:l,endOffset:s}=a,c=e.slice(0,l).split("\n").length,d=e.lastIndexOf("\n",l-1)+1,u=e.slice(0,s).split("\n").length,m=e.lastIndexOf("\n",s-1)+1,f={startLine:String(c),endLine:String(u),startColumn:String(l-d),endColumn:String(s-m),sourceStartOffset:String(l),sourceEndOffset:String(s)};return{targetPath:`${n||t}:${c}-${u}`,attributes:f}})(A,m,f,e.selectedText,e.markdownStartOffset??e.startOffset,e.markdownOccurrenceIndex),testIdPrefix:"markdown-text-selection"})]})}),h?(0,o.jsx)(k.W,{value:h,children:t}):t}},34721:function(e,t,n){"use strict";n.d(t,{k4:function(){return $},up:function(){return k}});var o=n(27573),r=n(7653),i=n(3458),a=n(56426),l=n(24191),s=n(360),c=n(362),d=n(45734),u=n(54781),m=n(95777),f=n(46511),p=n(51904),h=n(49817),g=n(42940),v=n(26063),b=n(47482);let x=new WeakSet,w=new DOMRect(0,0,0,0);function y(e){let t=2166136261;for(let n=0;n<e.length;n+=1)t^=e.charCodeAt(n),t=Math.imul(t,16777619);return(t>>>0).toString(16).padStart(8,"0")}function k(e){let{candidate:t,fileName:n,filePath:o,sourceLabel:r,commentId:i,contextId:a,feedback:l,metadata:s,selectionSurface:c}=e,d=t.viewportRect;return{schema:"mavis.html_selection.v1",contextId:a,fileName:n,...o?{filePath:o}:{},createdAtMs:Date.now(),selectionMode:"dom_node",selector:r,tagName:"TEXT",text:t.selectedText,attributes:{surface:"text-selection",source:r,...c?{selectionSurface:c}:{},...s?.attributes??{},...void 0!==t.startOffset&&void 0!==t.endOffset?{startOffset:String(t.startOffset),endOffset:String(t.endOffset)}:{},...void 0!==t.markdownStartOffset?{markdownStartOffset:String(t.markdownStartOffset)}:{},...void 0!==t.markdownViewportOffset?{markdownViewportOffset:String(t.markdownViewportOffset)}:{},...void 0!==t.markdownOccurrenceIndex?{markdownOccurrenceIndex:String(t.markdownOccurrenceIndex)}:{},...void 0!==t.markdownCodeBlockIndex&&void 0!==t.markdownCodeBlockStartOffset&&void 0!==t.markdownCodeBlockEndOffset&&t.markdownCodeBlockFingerprint?{markdownCodeBlockIndex:String(t.markdownCodeBlockIndex),markdownCodeBlockStartOffset:String(t.markdownCodeBlockStartOffset),markdownCodeBlockEndOffset:String(t.markdownCodeBlockEndOffset),markdownCodeBlockFingerprint:t.markdownCodeBlockFingerprint}:{}},rect:{x:d.x,y:d.y,width:d.width,height:d.height},viewport:{width:window.innerWidth,height:window.innerHeight},pageUrl:o||n,targetPath:s?.targetPath||r,commentId:i,feedback:l}}function C(e){if(void 0===e||!/^\d+$/u.test(e))return null;let t=Number(e);return Number.isSafeInteger(t)&&t>=0?t:null}function E(e){if(void 0===e||!/^\d+$/u.test(e))return null;let t=Number(e);return Number.isSafeInteger(t)&&t>0?t:null}function S(e){let t=/:(\d+)(?:-(\d+))?$/u.exec(e.targetPath.trim());if(t){let e=Number(t[1]),n=Number(t[2]??t[1]);if(Number.isFinite(e)&&Number.isFinite(n)&&e>0&&n>0){let t=Math.floor(e),o=Math.floor(n);return[Math.min(t,o),Math.max(t,o)]}}let n=E(e.attributes.startLine);if(null===n)return null;let o=E(e.attributes.endLine)??n;return[Math.min(n,o),Math.max(n,o)]}function _(e,t){let n=S(t);if(!n)return null;let[o,r]=n,i=e.querySelector(`.code-view-row[data-line='${o}']`),a=e.querySelector(`.code-view-row[data-line='${r}']`);if(!i||!a)return null;let l=Array.from(e.querySelectorAll(".code-view-row")).filter(e=>{let t=Number(e.dataset.line);return Number.isInteger(t)&&t>=o&&t<=r});if(0===l.length)return null;let s=C(t.attributes.startColumn),c=C(t.attributes.endColumn);if(null!==s&&null!==c){let e=i.querySelector(".code-view-line-content")??i,t=a.querySelector(".code-view-line-content")??a,n=(0,m.oW)(e,s,s+1),o=(0,m.oW)(t,Math.max(0,c-1),c);if(n&&o){let e=document.createRange();try{return e.setStart(n.startContainer,n.startOffset),e.setEnd(o.endContainer,o.endOffset),e}catch{}}}let d=[];for(let e of l){let t=e.querySelector(".code-view-line-content")??e,n=document.createTreeWalker(t,NodeFilter.SHOW_TEXT),o=[],r=n.nextNode();for(;r;)o.push(r),r=n.nextNode();o.length>0&&d.push(o)}if(0===d.length)return null;let u=[],f=d.map((e,t)=>{let n=e.map(e=>e.nodeValue??"").join("");for(let t of e){let e=t.nodeValue??"";for(let n=0;n<e.length;n+=1)u.push({node:t,offset:n})}return t<d.length-1&&u.push(null),n}).join("\n"),p=t.text.replace(/\r\n/gu,"\n"),h=e=>e.replace(/\s+/gu,""),g=h(f),v=h(p);if(!v)return null;let b=g.indexOf(v);if(b<0)return null;let x=[];for(let e=0;e<f.length;e+=1)/\s/u.test(f[e]??"")||x.push(e);let w=x[b],y=x[b+v.length-1];if(void 0===w||void 0===y)return null;let k=u[w],E=u[y];if(!k||!E)return null;let _=document.createRange();try{return _.setStart(k.node,k.offset),_.setEnd(E.node,E.offset+1),_}catch{return null}}function I(e){return(0,b.V)(e).trim()}function M(e){return Array.from(new Set([e.trim(),I(e)])).filter(Boolean)}function N(e){return I(e).replace(/\s+/gu,"")}function L(e,t){let n=[],o=[];e.forEach((t,r)=>{let i=document.createTreeWalker(t,NodeFilter.SHOW_TEXT),a=i.nextNode(),l="";for(;a;){let e=a.nodeValue??"";l+=e;for(let t=0;t<e.length;t+=1)n.push({node:a,offset:t});a=i.nextNode()}o.push(l),r<e.length-1&&n.push(null)});let r=o.join("\n"),i=r.replace(/\s+/gu,""),a=[];for(let e=0;e<r.length;e+=1)/\s/u.test(r[e]??"")||a.push(e);for(let e of M(t)){let t=e.replace(/\s+/gu,"");if(!t)continue;let o=i.indexOf(t);if(o<0||i.indexOf(t,o+t.length)>=0)continue;let r=n[a[o]??-1],l=n[a[o+t.length-1]??-1];if(!r||!l)continue;let s=document.createRange();try{return s.setStart(r.node,r.offset),s.setEnd(l.node,l.offset+1),s}catch{continue}}return null}function B(e,t){if(S(t)&&e.querySelector(".code-view-row"))return _(e,t);let n=t.text,o=e.querySelector(".markdown-file-viewport"),r=C(t.attributes.markdownViewportOffset)??C(t.attributes.sourceStartOffset);if(o&&null!==r){let e=Array.from(o.querySelectorAll("[data-markdown-source-from]")),i=e.reverse().find(e=>Number(e.dataset.markdownOriginalFrom??e.dataset.markdownSourceFrom)<=r&&r<Number(e.dataset.markdownOriginalTo??e.dataset.markdownSourceTo));if(!i)return null;let a=r-Number(i.dataset.markdownOriginalFrom??i.dataset.markdownSourceFrom),l=(0,m.oW)(i,a,a+n.length);if(l?.toString()===n)return l;let s=C(t.attributes.sourceEndOffset)??r;return L(e.reverse().filter(e=>!e.querySelector("[data-markdown-source-from]")&&Number(e.dataset.markdownOriginalFrom??e.dataset.markdownSourceFrom)<=s&&Number(e.dataset.markdownOriginalTo??e.dataset.markdownSourceTo)>Number(i.dataset.markdownOriginalFrom??i.dataset.markdownSourceFrom)),n)}let i=function(e){let t=Array.from(e.querySelectorAll(".matrix-markdown"));return t.length>0?t:[e]}(e),a=function(e,t){let n=C(t.attributes.markdownCodeBlockIndex),o=C(t.attributes.markdownCodeBlockStartOffset),r=C(t.attributes.markdownCodeBlockEndOffset);if(null===n||null===o||null===r||r<=o)return null;let i=e.querySelectorAll(".codeblock-code")[n];if(!i)return null;let a=t.attributes.markdownCodeBlockFingerprint;if(!a||y((0,m.ti)(i))===a){let e=(0,m.oW)(i,o,r);if(e){let n=N(t.text),o=N(e.toString());if(n&&o===n)return e}}return L([i],t.text)}(e,t);if(a)return a;if(void 0!==t.attributes.markdownCodeBlockIndex)return null;if(n){let e=L(i,n);if(e)return e;let t=i.flatMap(e=>{let t=(0,m.ti)(e),o=t.indexOf(n);if(o<0||t.indexOf(n,o+n.length)>=0)return[];let r=(0,m.oW)(e,o,o+n.length);return r?[r]:[]});if(1===t.length)return t[0]??null;for(let e of M(n)){if(e===n)continue;let t=i.flatMap(t=>{let n=(0,m.ti)(t),o=n.indexOf(e);if(o<0||n.indexOf(e,o+e.length)>=0)return[];let r=(0,m.oW)(t,o,o+e.length);return r?[r]:[]});if(1===t.length)return t[0]??null}}if(!n)return null;let l=i.flatMap(e=>{let t=(0,m.ti)(e),o=t.indexOf(n);if(o<0||t.indexOf(n,o+n.length)>=0)return[];let r=(0,m.oW)(e,o,o+n.length);return r?[r]:[]});return 1===l.length?l[0]??null:null}function R(e){return"edit"===e.attributes.intent||"edit"===e.attributes.requestedAction||"edit"===e.attributes.sourceAction}function O(e){return!!(e&&("stored-comment"===e.source||R(e.item)))}function T(e){return e instanceof Element?e:e.parentElement}function j(e,t){let n=T(e.startContainer)?.closest(".codeblock-code"),o=T(e.endContainer)?.closest(".codeblock-code");return!!(n&&n===o&&t.contains(n))}function A(e){let{hostRef:t,targets:n,activeContextId:a,testIdPrefix:l}=e,[s,c]=(0,r.useState)([]);(0,r.useEffect)(()=>{let e=t.current;if(!e)return;let o=()=>{let t=e.getBoundingClientRect(),o=[];for(let r of n)r.contextId!==a&&(r.resolveRanges?.()??(()=>{let e=r.resolveRange();return e?[e]:[]})()).forEach((n,i)=>{j(n,e)&&Array.from(n.getClientRects()).forEach(n=>{n.width<=0||n.height<=0||o.push({contextId:r.contextId,rangeIndex:i,left:n.left-t.left+e.scrollLeft,top:n.bottom-t.top+e.scrollTop-1,width:n.width})})});c(o)};o();let r=0,i=()=>{r||(r=window.requestAnimationFrame(()=>{r=0,o()}))};window.addEventListener("resize",i,{passive:!0}),window.addEventListener("scroll",i,{passive:!0,capture:!0});let l="undefined"==typeof ResizeObserver?null:new ResizeObserver(i);l?.observe(e);let s="undefined"==typeof MutationObserver?null:new MutationObserver(i);return s?.observe(e,{childList:!0,subtree:!0,characterData:!0}),()=>{r&&window.cancelAnimationFrame(r),window.removeEventListener("resize",i),window.removeEventListener("scroll",i,{capture:!0}),l?.disconnect(),s?.disconnect()}},[a,t,n]);let d=t.current;return d&&0!==s.length&&"undefined"!=typeof document?(0,i.createPortal)((0,o.jsx)("div",{"data-preview-text-selection-ui":"true",className:"pointer-events-none absolute inset-0","aria-hidden":"true",children:s.map((e,t)=>(0,o.jsx)("span",{"data-testid":`${l}-code-underline-${e.contextId}-${t}`,className:"absolute rounded-full bg-border_accent",style:{left:Math.round(e.left),top:Math.round(e.top),width:Math.round(e.width),height:1}},`${e.contextId}-${e.rangeIndex}-${t}`))}),d):null}function D(e){let{candidate:t,host:n,bottomInset:s,onAdd:d,canAdd:u=!0,onCopy:m,testIdPrefix:f}=e,h=(0,r.useRef)(null),[g,v]=(0,r.useState)(170),[b,x]=(0,r.useState)(0);(0,r.useLayoutEffect)(()=>{let e=h.current;if(!e)return;let t=()=>{let t=Math.ceil(e.getBoundingClientRect().width);t>0&&v(e=>e===t?e:t),x(e=>e+1)};t(),window.addEventListener("resize",t,{passive:!0});let o="undefined"==typeof ResizeObserver?null:new ResizeObserver(t);return o?.observe(e),n&&o?.observe(n),()=>{window.removeEventListener("resize",t),o?.disconnect()}},[n]);let w=(0,a.bi)(),y=(0,r.useMemo)(()=>(0,c.D5)(t.buttonAnchorRect,n,g,t.selectionBottom,s,t.buttonReleaseAlignment),[s,w,t.buttonAnchorRect,t.buttonReleaseAlignment,t.selectionBottom,n,b,g]);return"undefined"==typeof document?null:(0,i.createPortal)((0,o.jsx)(l.X,{ref:h,"data-preview-text-selection-ui":"true","data-testid":`${f}-toolbar`,style:y,className:"desktop-text-ui-small-strong",aiLabel:(0,p.t)("chat_selection.add_to_chat"),onAsk:u?d:void 0,primaryButtonProps:{"aria-keyshortcuts":"Tab","data-chat-selection-add-button":"true","data-testid":`${f}-add-to-task`},children:(0,o.jsx)("button",{type:"button","data-testid":`${f}-copy`,onClick:e=>{e.preventDefault(),e.stopPropagation(),m()},children:(0,p.t)("common.copy")})}),n??document.body)}function $(e){let{hostRef:t,externalSelection:n,fileName:l,filePath:c,sourceLabel:b="preview-text-selection",enabled:C=!0,onAddComment:E,onSendComment:I,onRemoveComment:M,commentItems:N,showCommentAnchors:L=!0,showCommentHighlights:$=!0,commentHighlightNames:P=f.GC,selectionSurface:H,openEditRequest:z,enableEditAction:F=!1,commentVariant:q="small",editComposerVariant:W,keepComposerOpenOnSubmit:U="large"===q,getSelectionMetadata:V,composerPlacement:K="floating",editComposerPlacement:Q,getInlineComposerHost:G,onOpenComposerChange:X,onTextSelectionEditComposerChange:Y,renderComposer:J,bottomInset:Z=0,testIdPrefix:ee="preview-text-selection"}=e,[et,en]=(0,r.useState)(null),[eo,er]=(0,r.useState)(null);(0,r.useEffect)(()=>{void 0!==n&&en(n)},[n]);let ei=(0,r.useRef)(0),ea=(0,r.useRef)(new Set),el=(0,r.useRef)(null),es=(0,r.useMemo)(()=>(N??[]).filter(e=>!H||e.attributes.selectionSurface===H||!e.attributes.selectionSurface&&e.attributes.source===b),[N,H,b]),ec=(0,r.useMemo)(()=>"inline"===K?es.filter(R):[],[K,es]),ed=O(eo),eu=ed?W??q:q,em="large"===eu?eo?.item.contextId??ec[0]?.contextId??null:null,ef=(0,r.useMemo)(()=>{let e=[...es];eo&&e.push(eo.item),"inline"===K&&e.push(...ec);let t=new Set;return e.filter(e=>!t.has(e.contextId)&&(t.add(e.contextId),!0))},[K,ec,eo,es]),ep=(0,r.useMemo)(()=>ef.map(e=>({contextId:e.contextId,resolveRange:()=>{let n=t.current;return n?B(n,e):null},...P.stored===f.GC.stored?{shouldPaintStoredRange:e=>{let n=t.current;return!n||!j(e,n)}}:{},...S(e)?{resolveRanges:()=>{let n=t.current;if(!n)return[];if(n.querySelector(".code-view-row"))return function(e,t){let n=_(e,t);return n?Array.from(e.querySelectorAll(".code-view-row")).filter(e=>{let n=Number(e.dataset.line),[o,r]=S(t)??[0,0];return Number.isInteger(n)&&n>=o&&n<=r}).flatMap(e=>{let t=e.querySelector(".code-view-line-content");if(!t)return[];let o=document.createRange();o.selectNodeContents(t);let r=document.createRange();try{let e=n.compareBoundaryPoints(Range.START_TO_START,o)>0?n.startContainer:o.startContainer,t=e===n.startContainer?n.startOffset:o.startOffset,i=0>n.compareBoundaryPoints(Range.END_TO_END,o)?n.endContainer:o.endContainer,a=i===n.endContainer?n.endOffset:o.endOffset;return r.setStart(e,t),r.setEnd(i,a),r.collapsed?[]:[r]}catch{return[]}}):[]}(n,e);let o=B(n,e);return o?[o]:[]}}:{}})),[P.stored,ef,t]),eh=(0,r.useMemo)(()=>es.map((e,n)=>({contextId:e.contextId,referenceNumber:n+1,quotedText:e.text,comment:e.feedback,selectionKind:"text-range",value:e,resolveRange:()=>{let n=t.current;return n?B(n,e):null},resolveElement:()=>{let n=t.current;if(!n)return null;let[o,r]=S(e)??[],i=r??o;return i?n.querySelector(`.code-view-row[data-line='${i}']`):null}})),[t,es]),eg=(0,r.useMemo)(()=>$||P!==f.GC?ep:ep.filter(e=>e.contextId===em),[em,P,ep,$]);(0,f.QR)(eg,em,P);let ev=(0,r.useCallback)(()=>{window.getSelection?.()?.removeAllRanges()},[]),eb=(0,r.useCallback)(async()=>{if(!et)return;let e=await (0,g.v)(et.selectedText);h.useToastStore.getState().addToast(e?"success":"error",e?(0,p.t)("copied"):(0,p.t)("chat_panel.copy_failed")),en(null),ev()},[et,ev]),ex=(0,r.useCallback)(e=>{if(!et||!E)return;let t=et.metadata??V?.(et),n=ei.current+1;ei.current=n;let o=`text-selection-${(c||l).replace(/[^a-zA-Z0-9_-]+/gu,"-").replace(/^-+|-+$/gu,"").slice(0,80)||"text"}-${function(){try{return crypto.randomUUID()}catch{return`${Date.now()}-${Math.random().toString(36).slice(2)}`}}()}`,r=k({candidate:et,fileName:l,...c?{filePath:c}:{},sourceLabel:b,commentId:n,contextId:o,feedback:"",...H?{selectionSurface:H}:{},metadata:{...t??{},attributes:{...t?.attributes??{},..."edit"===e?{intent:"edit",requestedAction:"edit",sourceAction:"edit"}:{}}}});"edit"===e&&Y?.(!0),E(r),er({item:r,anchorRect:et.composerAnchorRect??et.viewportRect,source:"selection"}),en(null),ev()},[et,ev,l,c,V,E,Y,H,b]),ew=(0,r.useCallback)(()=>ex("comment"),[ex]);(0,r.useEffect)(()=>{if(!et)return;let e=e=>{if("Tab"!==e.key||e.shiftKey||e.metaKey||e.ctrlKey||e.altKey||e.isComposing||e.repeat)return;let n=t.current?.querySelector('[data-chat-selection-add-button="true"]');n&&"hidden"!==window.getComputedStyle(n).visibility&&(e.preventDefault(),e.stopPropagation(),ew())};return document.addEventListener("keydown",e,!0),()=>document.removeEventListener("keydown",e,!0)},[et,ew,t]);let ey=(0,r.useCallback)(function(e){let n=arguments.length>1&&void 0!==arguments[1]&&arguments[1];if(!n&&R(e))return;let o=t.current,r=o?B(o,e):null,{x:i,y:a,width:l,height:s}=e.rect;en(null),er({item:e,anchorRect:r?function(e){let t=e.getClientRects();return t[t.length-1]??e.getBoundingClientRect()}(r):new DOMRect(i,a,l,s),source:"stored-comment"})},[t]),ek=(0,r.useCallback)(e=>{if(!eo||!E)return;let t=(0,v.Sb)({...eo.item,createdAtMs:eo.item.createdAtMs},e);if(R(t)&&I){E(t),I(t),er(null);return}E(t),U?er(t=>t&&t.item.contextId===eo.item.contextId?{...t,item:{...t.item,feedback:e}}:t):er(null)},[U,E,I,eo]),eC=(0,r.useCallback)(()=>{eo&&(M?.(eo.item.contextId),er(null))},[M,eo]),eE=(0,r.useCallback)(()=>{if(!eo)return;let e=O(eo),t=e?W??q:q;"selection"===eo.source&&("large"===t||e)&&!eo.item.feedback.trim()&&M?.(eo.item.contextId),er(null)},[q,W,M,eo]),eS=(0,r.useCallback)(e=>{if(!eo||!E||!I)return;let t=(0,v.Sb)({...eo.item,createdAtMs:eo.item.createdAtMs},e);E(t),I(t),er(null)},[E,I,eo]);(0,r.useLayoutEffect)(()=>{X?.(eo?.item??null)},[X,eo?.item]),(0,r.useEffect)(()=>{eo||Y?.(!1)},[Y,eo]),(0,r.useEffect)(()=>{if(!z||el.current===z.token)return;let e=N?.find(e=>e.contextId===z.contextId);e&&(el.current=z.token,!x.has(z)&&(x.add(z),1)&&ey(e,!0))},[N,ey,z]),(0,r.useEffect)(()=>{let e=eo?.item.contextId;if(e&&N){if(N.some(t=>t.contextId===e)){ea.current.add(e);return}ea.current.has(e)&&(er(t=>t?.item.contextId===e?null:t),ea.current.delete(e))}},[N,eo?.item.contextId]),(0,r.useEffect)(()=>{if(void 0!==n||!C||!E)return;let e=!1,o=!1,r=null,i=e=>en(e),a=()=>{let e=t.current;e&&i(function(e){let t=window.getSelection?.();if(!t||0===t.rangeCount||t.isCollapsed)return null;let n=t.toString(),o=n.trim();if(!o)return null;let r=t.getRangeAt(t.rangeCount-1);if(!function(e,t){try{return e.intersectsNode(t)}catch{return t.contains(e.commonAncestorContainer)}}(r,e))return null;let i=r.getBoundingClientRect(),a=Array.from(r.getClientRects()).filter(e=>e.width>0||e.height>0),l=a[0]??i,s=a[a.length-1]??i;if(s.width<=0&&s.height<=0||i.width<=0&&i.height<=0)return null;let c=e.getBoundingClientRect(),d=Math.max(0,c.top),u=Math.min(window.innerHeight,c.bottom),f=a.filter(e=>e.bottom>d&&e.top<u),p=(0,m.p4)(t),h=("start"===p?f[0]:f[f.length-1])??s;if(h.bottom<=d||h.top>=u)return null;let g=n.length-n.trimStart().length,v=n.length-n.trimEnd().length,b=(0,m.c4)(e,r.startContainer,r.startOffset),x=(0,m.c4)(e,r.endContainer,r.endOffset),w=T(r.startContainer)?.closest("[data-markdown-source-from]"),k=w?Number(w.dataset.markdownOriginalFrom??w.dataset.markdownSourceFrom)+(0,m.c4)(w,r.startContainer,r.startOffset):function(e,t,n){let o=Array.from(e.querySelectorAll(".matrix-markdown")),r=0;for(let e of o){if(e===t||e.contains(t)){let o=(0,m.c4)(e,t,n);return o<0?-1:r+o}r+=(0,m.ti)(e).length+1}return -1}(e,r.startContainer,r.startOffset),C=b<0?-1:b+g,E=x<0?-1:x-v,S=k<0?-1:k+g,_=w?void 0:function(e,t,n){if(n<0)return;let o=Array.from(e.querySelectorAll(".matrix-markdown")).map(m.ti).join("\n"),r=t.replace(/\s+/gu,"");if(!r)return;let i="",a=0;for(let e=0;e<o.length;e+=1){let t=o[e]??"";/\s/u.test(t)||(e<n&&(a+=1),i+=t)}let l=[],s=0;for(;s<=i.length-r.length;){let e=i.indexOf(r,s);if(e<0)break;l.push(e),s=e+Math.max(1,r.length)}if(0===l.length)return;let c=0,d=Math.abs((l[0]??0)-a);for(let e=1;e<l.length;e+=1){let t=Math.abs((l[e]??0)-a);t>=d||(c=e,d=t)}return c}(e,o,S),I=T(r.startContainer)?.closest(".codeblock-code"),M=T(r.endContainer)?.closest(".codeblock-code"),N=Array.from(e.querySelectorAll(".codeblock-code")),L=I?N.indexOf(I):-1,B=I?(0,m.c4)(I,r.startContainer,r.startOffset):-1,R=I?(0,m.c4)(I,r.endContainer,r.endOffset):-1,O=B<0?-1:B+g,j=R<0?-1:R-v,A=!!(I&&I===M&&L>=0&&O>=0&&j>O);return{selectedText:o,anchorRect:s,buttonAnchorRect:h,buttonReleaseAlignment:p,composerAnchorRect:l,selectionBottom:Math.max(...(f.length>0?f:[h]).map(e=>e.bottom)),viewportRect:i,...C>=0&&E>C?{startOffset:C,endOffset:E}:{},...S>=0?{markdownStartOffset:S}:{},...w&&S>=0?{markdownViewportOffset:S}:{},...void 0!==_?{markdownOccurrenceIndex:_}:{},...A&&I?{markdownCodeBlockIndex:L,markdownCodeBlockStartOffset:O,markdownCodeBlockEndOffset:j,markdownCodeBlockFingerprint:y((0,m.ti)(I))}:{}}}(e))},l=()=>{null!==r&&window.clearTimeout(r),r=window.setTimeout(()=>{r=null,e&&(e=!1,o=!1,a())},0)},s=()=>{e=!0,o&&l()},c=()=>{o=!0,l()},d=e=>{let t=e?.target;t instanceof HTMLElement&&t.closest('[data-preview-text-selection-ui="true"], [data-chat-selection-ui="true"]')||(null!==r&&(window.clearTimeout(r),r=null),o=!1,i(null),"small"===(O(eo)?W??q:q)&&(eo&&R(eo.item)&&!eo.item.feedback.trim()&&M?.(eo.item.contextId),er(null)))},u=e=>{let n=t.current,o=e.target;(o===e.currentTarget||n&&o instanceof Node&&(n.contains(o)||o.contains(n)))&&d(e)},f=e=>{"Escape"===e.key&&(null!==r&&(window.clearTimeout(r),r=null),o=!1,i(null),er(null))};return document.addEventListener("selectionchange",s),document.addEventListener("mouseup",c),document.addEventListener("touchend",c),document.addEventListener("keyup",c),document.addEventListener("mousedown",d),window.addEventListener("resize",d),window.addEventListener("scroll",u,!0),document.addEventListener("keydown",f),()=>{null!==r&&window.clearTimeout(r),document.removeEventListener("selectionchange",s),document.removeEventListener("mouseup",c),document.removeEventListener("touchend",c),document.removeEventListener("keyup",c),document.removeEventListener("mousedown",d),window.removeEventListener("resize",d),window.removeEventListener("scroll",u,!0),document.removeEventListener("keydown",f)}},[q,W,n,C,t,E,M,eo]);let[e_,eI]=(0,r.useState)(null),eM=ed?Q??K:K,eN="inline"===eM&&eo&&e_===eo.item.contextId?"floating":eM,eL="inline"===eN&&eo?G?.(eo.item)??null:t.current,eB=(0,a.bi)(),eR=(0,r.useRef)(null);(0,r.useLayoutEffect)(()=>{if("inline"!==eN||!eo)return;let e=eR.current,n=t.current;e&&n&&"blocked"===function(e,t){let n=(0,a.Z9)();if(!n)return"clear";let o=(0,a.Nz)();if(o?.contains(t))return"clear";let r=e.getBoundingClientRect(),i=a.rp;if(!(r.left<n.right+i&&n.left-i<r.right&&r.top<n.bottom+i&&n.top-i<r.bottom))return"clear";let l=t.getBoundingClientRect(),s=t.scrollHeight-t.clientHeight,c=[{delta:r.top-(n.bottom+i),fits:n.bottom+i+r.height<=l.bottom},{delta:r.bottom-(n.top-i),fits:n.top-i-r.height>=l.top}].filter(e=>{let{delta:n,fits:o}=e;return o&&t.scrollTop+n>=0&&t.scrollTop+n<=s}).sort((e,t)=>Math.abs(e.delta)-Math.abs(t.delta))[0];return c?(t.scrollTop+=c.delta,"scrolled"):"blocked"}(e,n)&&eI(eo.item.contextId)},[eL,eN,eB,t,eo]);let eO=(0,r.useMemo)(()=>{if("inline"!==eN)return(0,d.p)(eo?.anchorRect??w,eu,eL,Z)},[Z,eL,eN,eu,eB,eo?.anchorRect]),eT=ed?`chat-selection-composer-${eo?.item.contextId??"unknown"}`:`${ee}-comment`,ej=ed?`chat-selection-composer-container-${eo?.item.contextId??"unknown"}`:`${ee}-composer`,eA=J&&eN===K&&eu===q;return C&&(E||void 0!==n)?(0,o.jsxs)(o.Fragment,{children:[L?(0,o.jsx)(u.V,{items:eh,onOpenEdit:ey,activeContextId:em,hostRef:t,anchorSurface:"html-preview",testIdPrefix:`${ee}-badge`,selectionUiAttribute:"data-preview-text-selection-ui",selectionUi:!0}):null,$&&P.stored===f.GC.stored?(0,o.jsx)(A,{hostRef:t,targets:eg,activeContextId:em,testIdPrefix:ee}):null,et?(0,o.jsx)(D,{candidate:et,host:t.current,bottomInset:Z,onAdd:ew,canAdd:!!E,onCopy:eb,testIdPrefix:ee}):null,eo&&eL?(0,i.createPortal)((0,o.jsx)("div",{"data-preview-text-selection-ui":"true",ref:eR,"data-testid":ej,style:eO,className:"inline"===eN?"markdown-text-selection-comment-wrapper w-full":void 0,children:eA?J({item:eo.item,onSubmit:ek,...I?{onSend:eS}:{},onCancel:eE,...M?{onDelete:eC}:{},testIdPrefix:eT}):(0,o.jsx)(s.m,{anchorContext:{surface:"html-preview",contextId:eo.item.contextId,selectionKind:"text-range"},variant:eu,initialValue:eo.item.feedback,onSubmit:ek,onSend:I?eS:void 0,onCancel:eE,onDelete:M?eC:void 0,testIdPrefix:eT})},eo.item.contextId),eL):null]}):null}},8770:function(e,t,n){"use strict";n.d(t,{j:function(){return a}});var o=n(27573),r=n(7653),i=n(51904);function a(e){let{hostRef:t,isOpen:n,query:a,matchCount:l,currentIndex:s,testIdPrefix:c,rightInset:d,onOpen:u,onClose:m,onQueryChange:f,onNext:p,onPrevious:h}=e,g=(0,r.useRef)(null),v=(0,r.useRef)(null),b=(0,r.useRef)(!1);(0,r.useEffect)(()=>{let e=e=>{let n=t.current;b.current=!!(n&&e.target instanceof Node&&n.contains(e.target))},o=e=>{let o=e.target,r=o instanceof Node&&!!g.current?.contains(o);if((e.metaKey||e.ctrlKey)&&"f"===e.key.toLowerCase()){let n=t.current,i=n&&o instanceof Node&&n.contains(o);if(!r&&!i&&!b.current||!r&&function(e){if(!(e instanceof HTMLElement))return!1;let t=e.tagName.toLowerCase();return e.isContentEditable||"input"===t||"textarea"===t||"select"===t}(o))return;e.preventDefault(),e.stopPropagation(),u();return}n&&r&&"Escape"===e.key&&(e.preventDefault(),e.stopPropagation(),m())};return window.addEventListener("pointerdown",e,!0),window.addEventListener("keydown",o,!0),()=>{window.removeEventListener("pointerdown",e,!0),window.removeEventListener("keydown",o,!0)}},[t,n,m,u]),(0,r.useEffect)(()=>{n&&window.requestAnimationFrame(()=>{v.current?.focus(),v.current?.select()})},[n]);let x=(0,r.useCallback)(e=>{"Enter"===e.key&&(e.preventDefault(),e.shiftKey?h():p())},[p,h]);if(!n)return null;let w=a&&l>0?s+1:0,y=0===l;return(0,o.jsxs)("div",{ref:g,"data-scoped-find-ui":"true","data-app-shortcut-priority":"text-editor","data-testid":`${c}-find-bar`,className:"desktop-text-ui-small absolute top-5 z-[7] flex w-[240px] max-w-[calc(100%-40px)] flex-col overflow-hidden rounded-[14px] border-[0.5px] border-border_default bg-bg_grouped_secondary_elevated text-[13px] text-text_default_primary shadow-[0_8px_28px_rgba(10,10,10,0.12)]",style:d?{right:`calc(1.25rem + ${d})`}:{right:"1.25rem"},onMouseDown:e=>e.stopPropagation(),children:[(0,o.jsxs)("div",{className:"flex h-10 items-center gap-2 px-3",children:[(0,o.jsx)("span",{"aria-hidden":"true",className:"text-[17px] leading-none text-text_default_secondary",children:"⌕"}),(0,o.jsx)("input",{ref:v,"data-testid":`${c}-find-input`,value:a,placeholder:(0,i.t)("file_panel.find_placeholder"),"aria-label":(0,i.t)("file_panel.find_label"),onChange:e=>f(e.target.value),onKeyDown:x,className:"desktop-text-ui-body h-8 min-w-0 flex-1 bg-transparent text-[15px] leading-5 text-text_default_primary outline-none placeholder:text-text_default_tertiary"}),(0,o.jsx)("div",{className:"h-5 w-[0.5px] bg-border_default"}),(0,o.jsx)("button",{type:"button","data-testid":`${c}-find-close`,"aria-label":(0,i.t)("file_panel.find_close"),onClick:m,className:"h-7 w-7 rounded-md text-[22px] leading-none text-text_default_secondary hover:bg-bg_interaction_tertiary_hover",children:"\xd7"})]}),(0,o.jsxs)("div",{className:"flex h-9 items-center border-t-[0.5px] border-border_default px-3 text-text_default_secondary",children:[(0,o.jsxs)("div",{className:"flex items-center gap-1",children:[(0,o.jsx)("button",{type:"button","data-testid":`${c}-find-previous`,"aria-label":(0,i.t)("file_panel.find_previous"),disabled:y,onClick:h,className:"h-7 w-7 rounded-md text-[20px] leading-none hover:bg-bg_interaction_tertiary_hover disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent",children:"↑"}),(0,o.jsx)("button",{type:"button","data-testid":`${c}-find-next`,"aria-label":(0,i.t)("file_panel.find_next"),disabled:y,onClick:p,className:"h-7 w-7 rounded-md text-[20px] leading-none hover:bg-bg_interaction_tertiary_hover disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent",children:"↓"})]}),(0,o.jsxs)("span",{"data-testid":`${c}-find-results`,className:"ml-auto whitespace-nowrap",children:[w," / ",l," ",(0,i.t)("file_panel.find_results")]})]})]})}},26063:function(e,t,n){"use strict";n.d(t,{mE:function(){return d},fw:function(){return x},Z:function(){return w},Sb:function(){return f},$Z:function(){return g},t_:function(){return p},se:function(){return v}});var o=n(59403),r=n(7653),i=n(13920),a=n(51459);function l(e,t){return(0,i.uS)((0,r.createElement)(e,{size:t}))}let s={close:l(a.Tw,18),confirm:l(a.cv,18),delete:l(a.pJ,18)};var c=n(99377);let d="mavis-html-selection",u="commentState",m="completed";function f(e,t){return{...e,feedback:t,attributes:{...e.attributes,[u]:m}}}function p(e){return!!e.feedback.trim()||e.attributes[u]===m}function h(e){return null!==e&&"object"==typeof e}function g(e){var t,n;return!!h(e)&&"string"==typeof e.selector&&"string"==typeof e.tagName&&"string"==typeof e.text&&h(e.attributes)&&!!h(t=e.rect)&&"number"==typeof t.x&&"number"==typeof t.y&&"number"==typeof t.width&&"number"==typeof t.height&&!!h(n=e.viewport)&&"number"==typeof n.width&&"number"==typeof n.height&&"string"==typeof e.pageUrl&&"string"==typeof e.targetPath}function v(e,t){var n,o,r;if(!h(e)||e.source!==d||"string"!=typeof e.token||e.token!==t)return null;if("ready"===e.type)return{source:d,token:e.token,type:"ready",payload:h(e.payload)?{enabled:"boolean"==typeof e.payload.enabled?e.payload.enabled:void 0}:void 0};if("element-selected"===e.type&&g(e.payload))return{source:d,token:e.token,type:"element-selected",payload:e.payload};if("comment-added"===e.type&&g(n=e.payload)&&"number"==typeof n.commentId&&"string"==typeof n.feedback&&(!("screenshotDataUrl"in n)||"string"==typeof n.screenshotDataUrl)&&(!("screenshotFileName"in n)||"string"==typeof n.screenshotFileName))return{source:d,token:e.token,type:"comment-added",payload:e.payload};if("comment-removed"===e.type&&h(o=e.payload)&&"number"==typeof o.commentId)return{source:d,token:e.token,type:"comment-removed",payload:e.payload};if("draft-changed"===e.type&&(null===e.payload||h(r=e.payload)&&g(r.selection)&&"string"==typeof r.feedback&&(void 0===r.commentId||Number.isSafeInteger(r.commentId)&&Number(r.commentId)>0)))return{source:d,token:e.token,type:"draft-changed",payload:e.payload};if("draft-restore-failed"===e.type&&h(e.payload)&&("target-missing"===e.payload.reason||"comment-missing"===e.payload.reason))return{source:d,token:e.token,type:"draft-restore-failed",payload:{reason:e.payload.reason}};if("composer-cancelled"===e.type)return{source:d,token:e.token,type:"composer-cancelled",payload:null};if("diagnostic"===e.type){let t=function(e){if(!h(e)||"page-control-event"!==e.event||"string"!=typeof e.eventType)return null;let t=t=>"string"==typeof e[t]?String(e[t]).slice(0,80):null,n=t=>"boolean"==typeof e[t]?!!e[t]:null,o=t=>"number"==typeof e[t]&&Number.isFinite(e[t])?Number(e[t]):null;return{event:"page-control-event",eventType:e.eventType.slice(0,80),eventPhase:o("eventPhase"),defaultPrevented:n("defaultPrevented")??!1,propagationStopped:n("propagationStopped")??!1,selectionModeEnabled:n("selectionModeEnabled")??!1,targetTag:t("targetTag"),targetInputType:t("targetInputType"),targetRole:t("targetRole"),targetDisabled:n("targetDisabled"),targetHasPointerCapture:n("targetHasPointerCapture"),button:o("button"),buttons:o("buttons"),pointerType:t("pointerType"),ts:o("ts")??0}}(e.payload);return t?{source:d,token:e.token,type:"diagnostic",payload:t}:null}return null}let b=`(() => {
  const source = '${d}';
  const bridgeToken = __MAVIS_HTML_SELECTION_BRIDGE_TOKEN__;
  const bridgeIcons = ${JSON.stringify(s)};
  const composerTokens = ${JSON.stringify(c.SELECTION_COMPOSER_TOKENS)};
  // Serialised rather than reimplemented, so this box grows and clamps on the
  // same numbers as the other comment boxes. Both close over nothing.
  const resolveCommentInputAutoGrow = ${o.Q1.toString()};
  const fitCommentInputHeight = ${o.aU.toString()};
  const markerColor = composerTokens.markerColor;
  if (window.__mavisHtmlSelectionBridgeInstalled) return;
  window.__mavisHtmlSelectionBridgeInstalled = true;
  if (document.currentScript && document.currentScript.parentNode) document.currentScript.remove();

  let enabled = false;
  // Canvas opts in: ordinary Previewer keeps its existing composer lifecycle.
  let preserveDraft = false;
  let draft = null;
  let hovered = null;
  let hoverBox = null;
  let activeElement = null;
  let activeBox = null;
  let composer = null;
  // The open box's cancel, so Escape anywhere on the page closes it.
  let cancelOpenComposer = null;
  // How far the composer has grown past its single line, for placement.
  let composerGrowth = 0;
  let placeholder = 'Add comment...';
  let commentSeq = 0;
  let nextCanvasCommentNumber = 0;
  const comments = [];
  // commentIds the bridge has locally removed but whose deletion has not yet
  // round-tripped through the host. If a stale seed-comments message arrives
  // with one of these ids before the host confirms the delete, we must NOT
  // re-create the marker — otherwise the user has to click Delete twice (the
  // first click splices locally and posts comment-removed, the second only
  // succeeds after the host has actually pruned the seed list).
  const pendingHostRemovalIds = new Set();
  // Stable internal id stays on each comment. The number you see on the
  // marker is purely a display index — comments are sorted by commentId and
  // the badge shows their 1-based position. After deleting one, the rest
  // automatically renumber from 1, but contextIds / store keys / screenshot
  // file names stay stable so any in-flight round-trip keeps lining up.
  const relabelMarkers = () => {
    const sorted = comments.slice().sort((a, b) => a.commentId - b.commentId);
    sorted.forEach((c, idx) => {
      if (!c.marker) return;
      const numberNode = c.marker.querySelector('[data-mavis-html-selection-marker-number]');
      if (numberNode) numberNode.textContent = String(idx + 1);
      c.displayIndex = idx + 1;
    });
  };


  const round = (value) => Math.round(value * 100) / 100;
  const toArray = (value) => Array.prototype.slice.call(value || []);
  const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
  const cssEscape = (value) => {
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, '\\\\$&');
  };

  const isBridgeUi = (target) => Boolean(target.closest && target.closest('[data-mavis-html-selection-ui]'));

  const ensureBox = (kind) => {
    const existing = kind === 'hover' ? hoverBox : activeBox;
    if (existing) return existing;
    const box = document.createElement('div');
    box.setAttribute('data-mavis-html-selection-ui', 'true');
    box.setAttribute('data-mavis-html-selection-box', kind);
    box.style.position = 'fixed';
    box.style.pointerEvents = 'none';
    box.style.boxSizing = 'border-box';
    box.style.display = 'none';
    box.style.zIndex = kind === 'hover' ? '2147483644' : '2147483645';
    box.style.border = '2px solid ' + markerColor;
    box.style.background = kind === 'hover' ? 'rgba(10, 132, 255, 0.08)' : 'rgba(10, 132, 255, 0.16)';
    box.style.borderRadius = '0';
    box.style.boxShadow = kind === 'hover' ? 'none' : '0 18px 48px rgba(15,23,42,0.16)';
    document.documentElement.appendChild(box);
    if (kind === 'hover') hoverBox = box;
    else activeBox = box;
    return box;
  };

  const createCommentBox = () => {
    const box = document.createElement('div');
    box.setAttribute('data-mavis-html-selection-ui', 'true');
    box.setAttribute('data-mavis-html-selection-box', 'comment');
    box.style.position = 'fixed';
    box.style.pointerEvents = 'none';
    box.style.boxSizing = 'border-box';
    box.style.display = 'none';
    box.style.zIndex = '2147483645';
    box.style.border = '2px solid ' + markerColor;
    box.style.background = 'rgba(10, 132, 255, 0.16)';
    box.style.borderRadius = '0';
    box.style.boxShadow = '0 18px 48px rgba(15,23,42,0.16)';
    document.documentElement.appendChild(box);
    return box;
  };

  const updateBox = (box, element) => {
    if (!box || !element || !document.documentElement.contains(element)) {
      if (box) box.style.display = 'none';
      return;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      box.style.display = 'none';
      return;
    }
    // Outset the highlight slightly so the blue border sits outside the element's
    // own border/glow edge instead of leaving a thin gap (the "white line") around it.
    const outset = 2;
    const viewportWidth = Math.max(0, window.innerWidth || document.documentElement.clientWidth || 0);
    const viewportHeight = Math.max(0, window.innerHeight || document.documentElement.clientHeight || 0);
    const rawLeft = rect.left - outset;
    const rawTop = rect.top - outset;
    const rawRight = rect.right + outset;
    const rawBottom = rect.bottom + outset;
    const left = clamp(rawLeft, 0, viewportWidth);
    const top = clamp(rawTop, 0, viewportHeight);
    const right = clamp(rawRight, 0, viewportWidth);
    const bottom = clamp(rawBottom, 0, viewportHeight);
    if (right <= left || bottom <= top) {
      box.style.display = 'none';
      return;
    }
    box.style.display = 'block';
    box.style.left = left + 'px';
    box.style.top = top + 'px';
    box.style.width = right - left + 'px';
    box.style.height = bottom - top + 'px';
  };

  const selectorFor = (element) => {
    if (element.id) return '#' + cssEscape(element.id);
    const stableAttrs = ['data-testid', 'data-test-id', 'aria-label', 'name'];
    for (const attr of stableAttrs) {
      const value = element.getAttribute(attr);
      if (value) return element.tagName.toLowerCase() + '[' + attr + '="' + value.replace(/"/g, '\\\\"') + '"]';
    }

    const parts = [];
    let node = element;
    while (
      node &&
      node.nodeType === Node.ELEMENT_NODE &&
      node !== document.documentElement &&
      node !== document.body &&
      parts.length < 5
    ) {
      let part = node.tagName.toLowerCase();
      const classNames = toArray(node.classList)
        .filter((name) => /^[a-zA-Z0-9_-]+$/.test(name))
        .slice(0, 2);
      if (classNames.length > 0) part += '.' + classNames.map(cssEscape).join('.');
      const parent = node.parentElement;
      if (parent) {
        const siblings = toArray(parent.children).filter((child) => child.tagName === node.tagName);
        if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.length > 0 ? 'html > body > ' + parts.join(' > ') : element.tagName.toLowerCase();
  };

  const targetPathFor = (element) => {
    const parts = [];
    let node = element;
    while (
      node &&
      node.nodeType === Node.ELEMENT_NODE &&
      node !== document.documentElement &&
      node !== document.body &&
      parts.length < 4
    ) {
      parts.unshift(node.tagName.toLowerCase());
      node = node.parentElement;
    }
    return parts.join(' > ') || element.tagName.toLowerCase();
  };

  const payloadFor = (element) => {
    const rect = element.getBoundingClientRect();
    const attributes = {};
    for (const attr of ['id', 'class', 'role', 'aria-label', 'data-testid', 'data-test-id']) {
      const value = element.getAttribute(attr);
      if (value) attributes[attr] = value;
    }
    return {
      selector: selectorFor(element),
      tagName: element.tagName.toLowerCase(),
      text: String(element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 220),
      attributes,
      rect: {
        x: round(rect.x),
        y: round(rect.y),
        width: round(rect.width),
        height: round(rect.height),
      },
      viewport: {
        width: Math.round(window.innerWidth || document.documentElement.clientWidth || 0),
        height: Math.round(window.innerHeight || document.documentElement.clientHeight || 0),
      },
      pageUrl: window.location.href || document.URL || 'about:srcdoc',
      targetPath: targetPathFor(element),
    };
  };

  const post = (type, payload) => {
    window.parent.postMessage({ source, token: bridgeToken, type, payload }, '*');
  };
  let lastControlPointerMoveDiagnosticAt = 0;
  const interactiveControlFor = (target) => {
    if (!(target instanceof Element)) return null;
    return target.closest(
      'input,button,select,textarea,a[href],[role="button"],[role="slider"],[contenteditable="true"]',
    );
  };
  const diagnosePageControlEvent = (event) => {
    const control = interactiveControlFor(event.target);
    if (!control || isBridgeUi(control)) return;
    const targetInputType =
      control instanceof HTMLInputElement ? String(control.type || 'text').toLowerCase() : null;
    const targetRole = control.getAttribute('role');
    const isSlider = targetInputType === 'range' || targetRole === 'slider';
    if (event.type === 'pointermove') {
      if (!isSlider) return;
      const now = Date.now();
      if (now - lastControlPointerMoveDiagnosticAt < 100) return;
      lastControlPointerMoveDiagnosticAt = now;
    }
    const eventPhase = event.eventPhase;
    const pointerId = typeof event.pointerId === 'number' ? event.pointerId : null;
    const emitFinalState = () => {
      let targetHasPointerCapture = null;
      try {
        if (pointerId !== null && typeof control.hasPointerCapture === 'function') {
          targetHasPointerCapture = Boolean(control.hasPointerCapture(pointerId));
        }
      } catch (_) {
        targetHasPointerCapture = null;
      }
      post('diagnostic', {
        event: 'page-control-event',
        eventType: event.type,
        eventPhase,
        defaultPrevented: Boolean(event.defaultPrevented),
        propagationStopped: Boolean(event.cancelBubble),
        selectionModeEnabled: enabled,
        targetTag: control.tagName ? control.tagName.toLowerCase() : null,
        targetInputType,
        targetRole,
        targetDisabled: 'disabled' in control ? Boolean(control.disabled) : null,
        targetHasPointerCapture,
        button: typeof event.button === 'number' ? event.button : null,
        buttons: typeof event.buttons === 'number' ? event.buttons : null,
        pointerType: typeof event.pointerType === 'string' ? event.pointerType : null,
        ts: Date.now(),
      });
    };
    if (typeof queueMicrotask === 'function') queueMicrotask(emitFinalState);
    else Promise.resolve().then(emitFinalState);
  };

  const refreshBoxes = () => {
    updateBox(hoverBox, hovered);
    updateBox(activeBox, activeElement);
    comments.forEach(positionComment);
    positionComposer();
  };

  const createMarker = (comment) => {
    const marker = document.createElement('div');
    marker.setAttribute('data-mavis-html-selection-ui', 'true');
    marker.setAttribute('data-mavis-html-selection-marker', String(comment.commentId));
    marker.style.position = 'fixed';
    marker.style.zIndex = '2147483647';
    marker.style.width = '24px';
    marker.style.height = '24px';
    marker.style.border = '0';
    marker.style.background = 'transparent';
    marker.style.padding = '0';
    marker.style.display = 'none';
    marker.style.pointerEvents = 'auto';
    marker.style.cursor = 'pointer';
    marker.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openComposer(comment.element, comment);
    });

    const numberButton = document.createElement('div');
    numberButton.textContent = String(comment.commentId);
    numberButton.setAttribute('data-mavis-html-selection-marker-number', String(comment.commentId));
    numberButton.style.position = 'absolute';
    numberButton.style.inset = '0';
    numberButton.style.width = '24px';
    numberButton.style.height = '24px';
    numberButton.style.border = '1.5px solid #ffffff';
    numberButton.style.borderRadius = '999px';
    numberButton.style.background = markerColor;
    numberButton.style.color = '#ffffff';
    numberButton.style.font = '500 12px/20px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    numberButton.style.boxShadow = '0 10px 30px rgba(10,132,255,0.35)';
    numberButton.style.padding = '0';
    numberButton.style.display = 'flex';
    numberButton.style.alignItems = 'center';
    numberButton.style.justifyContent = 'center';
    numberButton.style.pointerEvents = 'auto';
    numberButton.style.cursor = 'pointer';

    const tooltip = document.createElement('div');
    tooltip.setAttribute('data-mavis-html-selection-ui', 'true');
    tooltip.setAttribute('data-mavis-html-selection-marker-tooltip', String(comment.commentId));
    tooltip.style.position = 'absolute';
    tooltip.style.left = 'calc(100% + 8px)';
    tooltip.style.top = '50%';
    tooltip.style.transform = 'translateY(-50%)';
    tooltip.style.maxWidth = '260px';
    tooltip.style.padding = '6px 12px';
    tooltip.style.borderRadius = '999px';
    tooltip.style.background = '#ffffff';
    tooltip.style.color = '#171717';
    tooltip.style.font = '500 13px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    tooltip.style.boxShadow = '0 0 20px rgba(10,10,10,0.08)';
    tooltip.style.whiteSpace = 'nowrap';
    tooltip.style.overflow = 'hidden';
    tooltip.style.textOverflow = 'ellipsis';
    tooltip.style.pointerEvents = 'auto';
    tooltip.style.display = 'none';
    tooltip.style.cursor = 'pointer';
    tooltip.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openComposer(comment.element, comment);
    });

    marker.addEventListener('mouseenter', () => {
      const text = (comment.feedback || '').trim();
      tooltip.textContent = text || ('Comment ' + (comment.displayIndex || comment.commentId));
      tooltip.style.display = 'block';
      updateBox(comment.box, comment.element);
    });
    marker.addEventListener('mouseleave', () => {
      tooltip.style.display = 'none';
      if (activeElement !== comment.element) {
        updateBox(comment.box, null);
      }
    });
    marker.appendChild(numberButton);
    marker.appendChild(tooltip);
    document.documentElement.appendChild(marker);
    return marker;
  };

  function positionComment(comment) {
    const element = comment.element;
    const isActive = activeElement === element;
    // Only show the highlight box when (a) selection mode is on AND (b) this
    // comment's element is the active one (open composer). Hover-driven show
    // is handled in the marker's mouseenter handler.
    updateBox(comment.box, enabled && isActive ? element : null);
    if (!enabled) {
      if (comment.marker) comment.marker.style.display = 'none';
      return;
    }
    if (!comment.marker || !element || !document.documentElement.contains(element)) {
      if (comment.marker) comment.marker.style.display = 'none';
      return;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      comment.marker.style.display = 'none';
      return;
    }
    const left = clamp(rect.left - 12, 8, Math.max(8, window.innerWidth - 32));
    const top = clamp(rect.bottom - 14, 8, Math.max(8, window.innerHeight - 32));
    comment.marker.style.display = 'block';
    comment.marker.style.left = left + 'px';
    comment.marker.style.top = top + 'px';
  }

  const removeComposer = () => {
    if (composer) composer.remove();
    composer = null;
    cancelOpenComposer = null;
    composerGrowth = 0;
    activeElement = null;
    updateBox(activeBox, null);
  };

  const clearDraft = () => {
    if (!preserveDraft) return;
    draft = null;
    post('draft-changed', null);
  };

  const syncDraftInput = () => {
    if (!preserveDraft || !draft || !composer) return;
    const input = composer.querySelector('[data-mavis-html-selection-input]');
    if (!input) return;
    draft = { ...draft, feedback: input.value };
    post('draft-changed', draft);
  };

  const clearComments = () => {
    // Sending stored comments only clears their markers, not a new unsent draft.
    // An edit of a cleared comment keeps its text/identity for host recovery,
    // but must not retain a submit closure pointing at the removed comment.
    if (preserveDraft) syncDraftInput();
    const keepComposer = preserveDraft && draft && !draft.commentId;
    if (!keepComposer) removeComposer();
    for (const comment of comments) {
      if (comment.marker) comment.marker.remove();
      if (comment.box) comment.box.remove();
    }
    comments.length = 0;
    commentSeq = 0;
    hovered = null;
    updateBox(hoverBox, null);
    if (preserveDraft && draft && draft.commentId) restoreDraft();
  };

  const resolveSeedElement = (seed) => {
    if (!seed) return null;
    if (seed.selector) {
      try {
        const found = document.querySelector(seed.selector);
        if (found) return found;
      } catch (_) { /* invalid selector — fall through */ }
    }
    if (seed.attributes && seed.attributes.id) {
      try {
        const byId = document.getElementById(seed.attributes.id);
        if (byId) return byId;
      } catch (_) { /* ignore */ }
    }
    if (seed.attributes && seed.attributes['data-testid']) {
      try {
        const byTestId = document.querySelector('[data-testid="' + String(seed.attributes['data-testid']).replace(/"/g, '\\\\"') + '"]');
        if (byTestId) return byTestId;
      } catch (_) { /* ignore */ }
    }
    return null;
  };

  const seedComments = (seeds) => {
    // Reconcile existing markers/boxes with the canonical set from the host
    // (React store), keyed by commentId. We only ADD or UPDATE here — never
    // delete a local comment just because it isn't in the seed list, because
    // a freshly-submitted comment can race with this round-trip and would
    // otherwise be wiped before its 'comment-added' has reached the host.
    // Host-driven deletions go through the dedicated 'clear-comments' /
    // remove-comment paths.
    let maxId = 0;
    const seedIds = new Set();
    for (const seed of seeds) {
      const commentId = Number(seed && seed.commentId);
      if (!Number.isFinite(commentId) || commentId <= 0) continue;
      seedIds.add(commentId);
      if (commentId > maxId) maxId = commentId;
      // Suppress re-creation of a comment the user just deleted locally but
      // whose deletion the host has not yet pruned from its store. Without
      // this guard, every Delete press would visibly bring the marker back
      // on the very next seedComments tick (so it would take two Delete
      // clicks to actually get rid of it).
      if (pendingHostRemovalIds.has(commentId)) continue;
      const existing = comments.find((c) => c.commentId === commentId);
      if (existing) {
        if (typeof seed.feedback === 'string') existing.feedback = seed.feedback;
        const resolved = resolveSeedElement(seed);
        if (resolved && resolved !== existing.element) {
          const editing = composer && activeElement === existing.element;
          existing.element = resolved;
          if (editing) {
            const input = composer.querySelector('[data-mavis-html-selection-input]');
            openComposer(resolved, existing, { feedback: input ? input.value : existing.feedback });
          }
        }
        positionComment(existing);
        continue;
      }
      const element = resolveSeedElement(seed);
      if (!element) continue; // DOM changed — skip stale entries; outer store still has them.
      const comment = {
        commentId,
        element,
        feedback: typeof seed.feedback === 'string' ? seed.feedback : '',
        box: createCommentBox(),
        marker: null,
      };
      comment.marker = createMarker(comment);
      positionComment(comment);
      comments.push(comment);
    }
    // Once the host has confirmed the deletion (i.e. the id is no longer in
    // the seed list), drop it from the pending set so future re-adds of a
    // brand-new comment with the same id (after a session reset) would work.
    pendingHostRemovalIds.forEach((id) => {
      if (!seedIds.has(id)) pendingHostRemovalIds.delete(id);
    });
    commentSeq = Math.max(commentSeq, maxId);
    relabelMarkers();
  };

  function removeComment(comment, notifyHost = true) {
    if (draft && draft.commentId === comment.commentId) clearDraft();
    const index = comments.indexOf(comment);
    if (index >= 0) comments.splice(index, 1);
    if (comment.marker) comment.marker.remove();
    if (comment.box) comment.box.remove();
    const strayMarkers = document.querySelectorAll(
      '[data-mavis-html-selection-marker="' + comment.commentId + '"]',
    );
    strayMarkers.forEach((node) => node.remove());
    if (activeElement === comment.element) removeComposer();
    if (hovered === comment.element) {
      hovered = null;
      updateBox(hoverBox, null);
    }
    if (notifyHost) {
      pendingHostRemovalIds.add(comment.commentId);
      post('comment-removed', { commentId: comment.commentId });
    }
    relabelMarkers();
  }

  const syncComposerInputHeight = () => {
    const input = composer && composer.querySelector('[data-mavis-html-selection-input]');
    if (!input) return;
    const computedLineHeight = Number.parseFloat(window.getComputedStyle(input).lineHeight);
    const lineHeight = computedLineHeight > 0 ? computedLineHeight : composerTokens.input.lineHeight;
    const next = fitCommentInputHeight(
      input,
      { minHeight: lineHeight, maxHeight: lineHeight * composerTokens.input.maxLines },
      resolveCommentInputAutoGrow,
    );
    if (!next) return;
    composerGrowth = next.height - lineHeight;
    // The one-line box keeps its fixed height. Past that it hugs the text: a fixed
    // height would let the page's box-sizing decide how much slack opens up above
    // the text. The actions stay on the bottom edge.
    composer.style.height = composerGrowth > 0 ? 'auto' : composerTokens.wrapper.height + 'px';
    composer.style.alignItems = composerGrowth > 0 ? 'flex-end' : 'center';
  };

  function positionComposer() {
    if (!composer || !activeElement || !document.documentElement.contains(activeElement)) return;
    const rect = activeElement.getBoundingClientRect();
    const bottomInset = composerTokens.position.bottomInset;
    const gap = composerTokens.position.gap;
    const width = Math.min(360, Math.max(260, Math.min(window.innerWidth - 32, rect.width)));
    // Width drives wrapping, so measure against the width the box is about to take.
    if (composer.style.width !== width + 'px') {
      composer.style.width = width + 'px';
      syncComposerInputHeight();
    }
    const composerHeight = composerTokens.wrapper.height + composerGrowth;
    const viewportInset = composerTokens.position.viewportInset;
    const left = clamp(
      rect.left + rect.width / 2 - width / 2,
      viewportInset,
      Math.max(viewportInset, window.innerWidth - width - viewportInset),
    );
    let top = rect.bottom + gap;
    if (top + composerHeight + bottomInset > window.innerHeight) top = rect.top - composerHeight - gap;
    top = clamp(
      top,
      viewportInset,
      Math.max(viewportInset, window.innerHeight - composerHeight - bottomInset),
    );
    composer.style.left = left + 'px';
    composer.style.top = top + 'px';
  }

  const createComposer = (initialValue, commentNumber, onSubmit, onCancel, onDelete) => {
    const wrapper = document.createElement('div');
    wrapper.setAttribute('data-mavis-html-selection-ui', 'true');
    wrapper.setAttribute('data-mavis-html-selection-composer', 'true');
    wrapper.style.position = 'fixed';
    wrapper.style.zIndex = '2147483647';
    wrapper.style.height = composerTokens.wrapper.height + 'px';
    wrapper.style.minHeight = composerTokens.wrapper.height + 'px';
    wrapper.style.display = 'flex';
    wrapper.style.alignItems = 'center';
    wrapper.style.gap = composerTokens.wrapper.gap + 'px';
    wrapper.style.border = composerTokens.wrapper.border;
    wrapper.style.borderRadius = composerTokens.wrapper.borderRadius + 'px';
    wrapper.style.background = composerTokens.wrapper.background;
    wrapper.style.boxShadow = composerTokens.wrapper.boxShadow;
    wrapper.style.padding = composerTokens.wrapper.padding;
    wrapper.style.backdropFilter = composerTokens.wrapper.backdropFilter;

    const input = document.createElement('textarea');
    input.rows = 1;
    input.value = initialValue || '';
    input.placeholder = placeholder;
    input.setAttribute('data-mavis-html-selection-input', 'true');
    input.style.minWidth = '0';
    input.style.flex = '1 1 auto';
    input.style.border = '0';
    input.style.outline = '0';
    input.style.background = 'transparent';
    input.style.color = composerTokens.input.color;
    input.style.font = composerTokens.input.font;
    input.style.caretColor = markerColor;
    input.style.display = 'block';
    input.style.boxSizing = 'border-box';
    input.style.height = composerTokens.input.lineHeight + 'px';
    // The box sits in the previewed page, whose textarea rules reach it too. A
    // min-height would also inflate the measurement the box grows from.
    input.style.minHeight = '0';
    input.style.maxHeight = 'none';
    input.style.boxShadow = 'none';
    input.style.margin = '0';
    input.style.padding = '0';
    input.style.resize = 'none';
    input.style.overflowX = 'hidden';
    input.style.overflowY = 'hidden';
    input.style.overflowWrap = 'anywhere';
    const placeholderStyle = document.createElement('style');
    placeholderStyle.textContent =
      '[data-mavis-html-selection-input]::placeholder { color: ' +
      composerTokens.input.placeholderColor +
      '; opacity: 1; }';
    input.addEventListener('keydown', (event) => {
      // While an IME is composing, Enter and Escape belong to its candidate window.
      if (event.isComposing || event.keyCode === 229) return;
      // Shift+Enter falls through to the textarea's native newline.
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        const value = input.value.trim();
        if (value) onSubmit(value);
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        onCancel('escape');
      }
    });

    const actionButton = document.createElement('button');
    actionButton.type = 'button';
    actionButton.style.flex = '0 0 auto';
    actionButton.style.width = composerTokens.actionButton.size + 'px';
    actionButton.style.height = composerTokens.actionButton.size + 'px';
    actionButton.style.padding = '0';
    actionButton.style.border = '0';
    actionButton.style.borderRadius = composerTokens.actionButton.borderRadius + 'px';
    actionButton.style.display = 'inline-flex';
    actionButton.style.alignItems = 'center';
    actionButton.style.justifyContent = 'center';
    actionButton.style.cursor = 'pointer';
    actionButton.style.transition = 'background-color 0.15s, color 0.15s';

    let hovering = false;
    const syncActionButton = () => {
      const hasValue = input.value.trim().length > 0;
      if (hasValue) {
        actionButton.innerHTML = bridgeIcons.confirm;
        actionButton.setAttribute('aria-label', 'Submit');
        actionButton.style.background = hovering
          ? composerTokens.actionButton.submitHoverBackground
          : composerTokens.actionButton.submitBackground;
        actionButton.style.color = composerTokens.actionButton.submitColor;
      } else {
        actionButton.innerHTML = bridgeIcons.close;
        actionButton.setAttribute('aria-label', 'Cancel');
        actionButton.style.background = hovering
          ? composerTokens.actionButton.cancelHoverBackground
          : composerTokens.actionButton.cancelBackground;
        actionButton.style.color = hovering
          ? composerTokens.actionButton.cancelHoverColor
          : composerTokens.actionButton.cancelColor;
      }
    };
    actionButton.addEventListener('mouseenter', () => {
      hovering = true;
      syncActionButton();
    });
    actionButton.addEventListener('mouseleave', () => {
      hovering = false;
      syncActionButton();
    });
    actionButton.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      const value = input.value.trim();
      if (value) onSubmit(value);
      else onCancel('dismiss');
    });
    input.addEventListener('input', () => {
      syncActionButton();
      syncDraftInput();
      syncComposerInputHeight();
      positionComposer();
    });
    syncActionButton();

    wrapper.appendChild(placeholderStyle);
    wrapper.appendChild(input);
    if (typeof onDelete === 'function') {
      const deleteButton = document.createElement('button');
      deleteButton.type = 'button';
      deleteButton.setAttribute('aria-label', 'Delete comment');
      deleteButton.innerHTML = bridgeIcons.delete;
      deleteButton.style.flex = '0 0 auto';
      deleteButton.style.width = composerTokens.actionButton.size + 'px';
      deleteButton.style.height = composerTokens.actionButton.size + 'px';
      deleteButton.style.padding = '0';
      deleteButton.style.border = '0';
      deleteButton.style.borderRadius = composerTokens.actionButton.borderRadius + 'px';
      deleteButton.style.display = 'inline-flex';
      deleteButton.style.alignItems = 'center';
      deleteButton.style.justifyContent = 'center';
      deleteButton.style.cursor = 'pointer';
      deleteButton.style.transition = 'background-color 0.15s, color 0.15s';
      deleteButton.style.background = 'transparent';
      deleteButton.style.color = composerTokens.deleteButton.color;
      deleteButton.style.marginRight = '-4px'; // collapse the 10px wrapper gap to ~4px against the action button
      deleteButton.addEventListener('mouseenter', () => {
        deleteButton.style.background = composerTokens.deleteButton.hoverBackground;
        deleteButton.style.color = composerTokens.deleteButton.hoverColor;
      });
      deleteButton.addEventListener('mouseleave', () => {
        deleteButton.style.background = 'transparent';
        deleteButton.style.color = composerTokens.deleteButton.color;
      });
      deleteButton.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        onDelete();
      });
      wrapper.appendChild(deleteButton);
    }
    wrapper.appendChild(actionButton);
    document.documentElement.appendChild(wrapper);
    window.setTimeout(() => input.focus(), 0);
    return wrapper;
  };

  const captureMarkedScreenshot = async (element, comment) => {
    try {
      if (!element || !document.documentElement.contains(element)) return undefined;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return undefined;
      const viewport = {
        width: Math.round(window.innerWidth || document.documentElement.clientWidth || 0),
        height: Math.round(window.innerHeight || document.documentElement.clientHeight || 0),
      };
      if (viewport.width <= 0 || viewport.height <= 0) return undefined;

      if (composer) composer.style.visibility = 'hidden';
      updateBox(comment.box, element);
      positionComment(comment);

      const padding = 64;
      const cropX = Math.max(0, Math.floor(rect.left - padding));
      const cropY = Math.max(0, Math.floor(rect.top - padding));
      const cropWidth = Math.min(viewport.width - cropX, Math.ceil(rect.width + padding * 2));
      const cropHeight = Math.min(viewport.height - cropY, Math.ceil(rect.height + padding * 2));
      if (cropWidth <= 0 || cropHeight <= 0) return undefined;

      const clone = document.documentElement.cloneNode(true);
      clone.querySelectorAll('script[data-mavis-html-selection-bridge], [data-mavis-html-selection-composer]').forEach((node) => node.remove());
      const serialized = new XMLSerializer().serializeToString(clone);
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="' +
        viewport.width +
        '" height="' +
        viewport.height +
        '"><foreignObject width="100%" height="100%">' +
        serialized +
        '</foreignObject></svg>';
      const image = new Image();
      const dataUrl = await new Promise((resolve, reject) => {
        image.onload = () => resolve('ok');
        image.onerror = reject;
        image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      }).then(() => {
        const scale = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(cropWidth * scale);
        canvas.height = Math.round(cropHeight * scale);
        const ctx = canvas.getContext('2d');
        if (!ctx) return undefined;
        ctx.scale(scale, scale);
        ctx.drawImage(image, cropX, cropY, cropWidth, cropHeight, 0, 0, cropWidth, cropHeight);
        return canvas.toDataURL('image/png');
      });
      return typeof dataUrl === 'string' ? dataUrl : undefined;
    } catch (_error) {
      return undefined;
    } finally {
      if (composer) composer.style.visibility = '';
    }
  };

  function openComposer(element, existingComment, restoredDraft) {
    if (!element || !document.documentElement.contains(element)) return;
    // A second DOM click must not silently overwrite an unsent Canvas comment.
    if (preserveDraft && draft && draft.feedback && !restoredDraft) {
      if (composer) composer.querySelector('[data-mavis-html-selection-input]').focus();
      else restoreDraft();
      return;
    }
    hovered = null;
    updateBox(hoverBox, null);
    // Hide any hover tooltips that may still be visible from the marker
    // the user just clicked — otherwise the pill would overlap the composer.
    const tooltips = document.querySelectorAll('[data-mavis-html-selection-marker-tooltip]');
    tooltips.forEach((node) => { (node).style.display = 'none'; });
    activeElement = element;
    updateBox(ensureBox('selected'), activeElement);
    removeComposer();
    activeElement = element;
    updateBox(ensureBox('selected'), activeElement);

    const handleCancel = (reason) => {
      clearDraft();
      removeComposer();
      // Escape leaves the annotation and comment mode on the canvas as well.
      if (reason === 'escape' && preserveDraft) post('composer-cancelled', null);
    };
    cancelOpenComposer = handleCancel;

    const handleSubmit = async (feedback) => {
      let comment = existingComment;
      if (!comment) {
        // Derive next id from the CURRENT comment set, not the monotonic
        // commentSeq — that way after the user deletes everything and
        // starts over, numbering restarts at 1 instead of resuming where the
        // previous run left off (e.g. 6, 7 again).
        const maxLocal = comments.reduce((m, c) => (c.commentId > m ? c.commentId : m), 0);
        const nextId = Math.max(maxLocal + 1, nextCanvasCommentNumber);
        commentSeq = nextId;
        comment = {
          commentId: nextId,
          element,
          feedback,
          box: createCommentBox(),
          marker: null,
        };
        comment.marker = createMarker(comment);
        comments.push(comment);
        relabelMarkers();
      } else {
        comment.feedback = feedback;
      }

      updateBox(comment.box, element);
      positionComment(comment);
      // Close the composer synchronously — the screenshot capture below is
      // async and the user might open a new composer in the meantime; if we
      // removed the composer after the await we would kill THAT composer
      // (race that previously made the second comment look "not submitted").
      // We only clear composer/activeElement if they still point at this
      // submission, otherwise we leave the newer composer alone.
      if (composer && activeElement === element) {
        removeComposer();
      }
      const payload = {
        ...payloadFor(element),
        commentId: comment.commentId,
        feedback,
        screenshotFileName: 'browser-comment-' + comment.commentId + '.png',
      };
      if (preserveDraft) {
        // Persist the comment before optional host-side capture. Leave the host's
        // saved draft intact until it receives this message and accepts the comment.
        draft = null;
        post('comment-added', payload);
        return;
      }
      const screenshotDataUrl = await captureMarkedScreenshot(element, comment);
      if (comments.indexOf(comment) === -1) return;
      if (screenshotDataUrl) payload.screenshotDataUrl = screenshotDataUrl;
      post('comment-added', payload);
    };

    composer = createComposer(
      restoredDraft ? restoredDraft.feedback : (existingComment ? existingComment.feedback : ''),
      existingComment
        ? (existingComment.displayIndex || existingComment.commentId)
        : (comments.length + 1),
      handleSubmit,
      handleCancel,
      existingComment ? () => removeComment(existingComment) : undefined,
    );
    if (preserveDraft) {
      draft = {
        selection: payloadFor(element),
        feedback: restoredDraft ? restoredDraft.feedback : (existingComment ? existingComment.feedback : ''),
        ...(existingComment ? { commentId: existingComment.commentId } : {}),
      };
      post('draft-changed', draft);
    }
    positionComposer();
    if (!restoredDraft) post('element-selected', payloadFor(element));
  }

  // Escape outside the box ends the annotation as well, so one press leaves it all.
  const handleEscapeKey = (event) => {
    if (!enabled || !preserveDraft || event.key !== 'Escape') return;
    if (event.isComposing || event.keyCode === 229) return;
    if (composer && composer.contains(event.target)) return;
    if (cancelOpenComposer) cancelOpenComposer('escape');
    else post('composer-cancelled', null);
  };
  document.addEventListener('keydown', handleEscapeKey, true);

  const restoreDraft = () => {
    if (!preserveDraft || !draft || !enabled || composer) return;
    const element = resolveSeedElement(draft.selection);
    if (!element) {
      post('draft-restore-failed', { reason: 'target-missing' });
      return;
    }
    const existing = draft.commentId ? comments.find((comment) => comment.commentId === draft.commentId) : null;
    if (draft.commentId && !existing) {
      post('draft-restore-failed', { reason: 'comment-missing' });
      return;
    }
    openComposer(element, existing, draft);
  };

  const handlePointerMove = (event) => {
    if (!enabled) return;
    const target = event.target;
    if (!(target instanceof Element) || isBridgeUi(target)) return;
    hovered = target;
    updateBox(ensureBox('hover'), hovered);
  };

  const handlePointerDown = (event) => {
    if (!enabled) return;
    const target = event.target;
    if (!(target instanceof Element) || isBridgeUi(target)) return;
    event.preventDefault();
  };

  const handlePointerLeave = () => {
    hovered = null;
    updateBox(hoverBox, null);
  };

  const handleClick = (event) => {
    if (!enabled) return;
    const target = event.target;
    if (!(target instanceof Element) || isBridgeUi(target)) return;
    event.preventDefault();
    event.stopPropagation();
    // If this element already has a comment, treat the click as "edit /
    // reopen" rather than spawning a new overlapping comment on top of it.
    const existing = comments.find((c) => c.element === target);
    if (existing) {
      openComposer(target, existing);
      return;
    }
    openComposer(target, null);
  };

  const setEnabled = (nextEnabled) => {
    enabled = Boolean(nextEnabled);
    document.documentElement.style.cursor = enabled ? 'crosshair' : '';
    if (enabled) {
      document.addEventListener('pointerdown', handlePointerDown, true);
      document.addEventListener('pointermove', handlePointerMove, true);
      document.addEventListener('pointerleave', handlePointerLeave, true);
      document.addEventListener('click', handleClick, true);
      restoreDraft();
    } else {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('pointermove', handlePointerMove, true);
      document.removeEventListener('pointerleave', handlePointerLeave, true);
      document.removeEventListener('click', handleClick, true);
      hovered = null;
      updateBox(hoverBox, null);
      syncDraftInput();
      removeComposer();
    }
    // Show/hide existing comment markers + selection boxes to match the new
    // selection-mode state. When disabled, hide them; when enabled, reposition.
    comments.forEach(positionComment);
  };

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.source !== source) return;
    if (typeof data.placeholder === 'string') placeholder = data.placeholder;
    if (data.type === 'set-enabled') {
      if (data.preserveDraft === true) preserveDraft = true;
      setEnabled(data.enabled);
    }
    if (data.type === 'clear-selected') {
      clearDraft();
      removeComposer();
    }
    if (data.type === 'clear-comments') clearComments();
    if (data.type === 'seed-comments') {
      if (Number.isSafeInteger(data.nextCanvasCommentNumber) && data.nextCanvasCommentNumber > 0) nextCanvasCommentNumber = data.nextCanvasCommentNumber;
      seedComments(Array.isArray(data.comments) ? data.comments : []);
    }
    if (preserveDraft && event.source === window.parent && data.token === bridgeToken &&
        data.type === 'canvas-locate-element' && typeof data.requestId === 'string' &&
        data.target && typeof data.target === 'object') {
      let selection = null;
      try {
        const element = typeof data.target.selector === 'string'
          ? document.querySelector(data.target.selector)
          : document.elementFromPoint(data.target.x * window.innerWidth, data.target.y * window.innerHeight);
        if (element && !isBridgeUi(element)) selection = payloadFor(element);
      } catch { /* An invalid or missing selector has no location. */ }
      post('canvas-element-location', { requestId: data.requestId, selection });
    }
    if (preserveDraft && event.source === window.parent && data.token === bridgeToken && data.type === 'canvas-remove-comment') {
      const comment = comments.find((item) => item.commentId === data.commentId);
      if (comment) removeComment(comment, false);
    }
    if (preserveDraft && enabled && event.source === window.parent && data.token === bridgeToken && data.type === 'canvas-edit-comment') {
      const comment = comments.find((item) => item.commentId === data.commentId);
      if (!comment || !document.documentElement.contains(comment.element)) {
        post('draft-restore-failed', { reason: 'target-missing' });
        return;
      }
      const previous = draft && comments.find((item) => item.commentId === draft.commentId);
      if (previous && draft.feedback === previous.feedback) clearDraft();
      if (!draft || !draft.feedback) comment.element.scrollIntoView?.({ block: 'center', inline: 'nearest' });
      openComposer(comment.element, comment);
    }
    if (data.type === 'restore-draft' && preserveDraft && event.source === window.parent) {
      if (data.draft === null) {
        draft = null;
        removeComposer();
      } else if (data.draft && typeof data.draft.feedback === 'string' && data.draft.selection && typeof data.draft.selection.selector === 'string') {
        if (composer) return;
        draft = data.draft;
        restoreDraft();
      }
    }
  });
  // Best effort final flush; host memory remains the source of truth after unmount.
  window.addEventListener('pagehide', syncDraftInput);
  window.addEventListener('resize', refreshBoxes);
  document.addEventListener('scroll', refreshBoxes, true);
  ['pointerdown', 'pointerup', 'pointercancel', 'click', 'input', 'change'].forEach((type) => {
    document.addEventListener(type, diagnosePageControlEvent, true);
  });
  document.addEventListener('pointermove', diagnosePageControlEvent, true);
  // Readiness is an initialization event, not an acknowledgement of set-enabled.
  // Both hosts reply to ready with set-enabled, so echoing it would loop forever.
  post('ready', { enabled });
})();`;function x(e){return`<script data-mavis-html-selection-bridge>${b.replace("__MAVIS_HTML_SELECTION_BRIDGE_TOKEN__",JSON.stringify(e))}</script>`}function w(e,t){var n;return n=x(t),/<\/body>/iu.test(e)?e.replace(/<\/body>/iu,`${n}</body>`):`${e}${n}`}},47482:function(e,t,n){"use strict";function o(e,t,n){e.text+=t;for(let o=0;o<t.length;o+=1)e.sourceOffsets.push(n+o)}function r(e,t,n){let o=t;for(;o<n&&"`"===e[o];)o+=1;return o-t}function i(e){let t={text:"",sourceOffsets:[]},n=0,i=null;for(;n<=e.length;){let a=e.indexOf("\n",n),l=a<0?e.length:a,s=e.slice(n,l),c=/^\s{0,3}(`{3,}|~{3,})/u.exec(s)?.[1];if(c){let e=c[0];null===i?i=e:i===e&&(i=null)}else if(i)for(let r=n;r<l;r+=1)o(t,e[r]??"",r);else!function(e,t,n,i){let a=e.slice(t,n),l=/^\s{0,3}(?:(?:#{1,6}|>|[-+*]|\d+[.)])\s+)(?:\[[ xX]\]\s+)?/u.exec(a),s=t+(l?.[0].length??0),c=0;for(;s<n;){let t=e[s]??"",a=e[s+1]??"";if("`"===t){let t=r(e,s,n);if(c===t){c=0,s+=t;continue}if(0===c&&function(e,t,n,o){let i=t;for(;i<n;){if("`"!==e[i]){i+=1;continue}let t=r(e,i,n);if(t===o)return!0;i+=t}return!1}(e,s+t,n,t)){c=t,s+=t;continue}for(let e=0;e<t;e+=1)o(i,"`",s+e);s+=t;continue}if(c>0){o(i,t,s),s+=1;continue}if("\\"===t&&s+1<n){o(i,a,s+1),s+=2;continue}if("!"===t&&"["===a){s+=2;continue}if("["===t){s+=1;continue}if("]"===t&&"("===a){let t=function(e,t,n){let o=1;for(let r=t;r<n;r+=1){let t=e[r];if("\\"===t){r+=1;continue}if("("===t&&(o+=1),")"===t&&0==(o-=1))return r+1}return t}(e,s+2,n);s=t>s+2?t:s+1;continue}if("]"===t||"*"===t||"_"===t||"~"===t){s+=1;continue}if("<"===t){let t=e.indexOf(">",s+1);if(t>=0&&t<n){let n=e.slice(s+1,t);/^(?:https?:\/\/|mailto:)/u.test(n)&&o(i,n.replace(/^mailto:/u,""),s+1+(n.startsWith("mailto:")?7:0)),s=t+1;continue}}if("|"===t){s+=1;continue}o(i,t,s),s+=1}}(e,n,l,t);if(a<0)break;o(t,"\n",a),n=a+1}return t}function a(e){return i(e).text}function l(e,t,n){let o=e[0];if(!o)return null;if(Number.isSafeInteger(n)&&(n??-1)>=0&&(n??e.length)<e.length)return e[n??0]??null;let r=Number.isFinite(t)&&(t??-1)>=0?t:void 0;return e.slice(1).reduce((e,t)=>{let n=t.endOffset-t.startOffset,o=e.endOffset-e.startOffset,i=void 0===r?n:Math.abs(t.startOffset-r),a=void 0===r?o:Math.abs(e.startOffset-r);return i!==a?i<a?t:e:n!==o?n<o?t:e:t.startOffset<e.startOffset?t:e},o)}function s(e,t,n,o){let r=t.trim();if(!r)return null;let a=l(function(e,t){let n=[],o=0;for(;o<=e.length-t.length;){let r=e.indexOf(t,o);if(r<0)break;n.push({startOffset:r,endOffset:r+t.length}),o=r+Math.max(1,t.length)}return n}(e,r),n,o);return a?a:l(function(e,t){let n=i(e),o=t.replace(/\s+/gu,"");if(!o)return[];let r="",a=[];for(let e=0;e<n.text.length;e+=1){let t=n.text[e]??"";/\s/u.test(t)||(r+=t,a.push(n.sourceOffsets[e]??-1))}let l=[],s=0;for(;s<=r.length-o.length;){let e=r.indexOf(o,s);if(e<0)break;let t=a[e],n=a[e+o.length-1];void 0!==t&&void 0!==n&&t>=0&&n>=0&&l.push({startOffset:t,endOffset:n+1}),s=e+Math.max(1,o.length)}return l}(e,r),n,o)||l(function(e,t){let n=t.trim().split(/\s+/gu).filter(Boolean),o=n[0];if(!o||n.length<2)return[];let r=[],i=0;for(;i<=e.length-o.length;){let t=e.indexOf(o,i);if(t<0)break;let a=t+o.length,l=!0;for(let t of n.slice(1)){let n=e.indexOf(t,a);if(n<0){l=!1;break}a=n+t.length}l&&r.push({startOffset:t,endOffset:a}),i=t+Math.max(1,o.length)}return r}(e,r),n,o)}n.d(t,{P:function(){return s},V:function(){return a}})},99377:function(e,t,n){"use strict";n.d(t,{SELECTION_COMPOSER_TOKENS:function(){return i}});var o=n(59403),r=n(42385);let i={markerColor:"#0A84FF",wrapper:{height:42,gap:10,border:"1px solid rgba(15, 23, 42, 0.10)",borderRadius:12,background:"rgba(255, 255, 255, 0.96)",boxShadow:"0 0 20px rgba(10,10,10,0.08)",padding:"8px 8px 8px 12px",backdropFilter:"blur(12px)"},position:{gap:12,viewportInset:16,bottomInset:24},input:{color:"#171717",placeholderColor:"#adadad",font:`400 14px/20px ${r.IF}`,lineHeight:o.OQ.input.lineHeight,maxLines:o.OQ.input.maxLines},actionButton:{size:30,borderRadius:9999,submitBackground:"#171717",submitHoverBackground:"#303030",submitColor:"#ffffff",cancelBackground:"transparent",cancelHoverBackground:"rgba(15, 23, 42, 0.06)",cancelColor:"rgb(148, 163, 184)",cancelHoverColor:"#475569"},deleteButton:{color:"#adadad",hoverBackground:"#0a0a0a0a",hoverColor:"#666666"}};["surface","border","shadow","text","caret","primary","primary-hover","primary-text","cancel-text","cancel-hover","cancel-hover-text","marker","marker-text"].map(e=>`--mavis-selection-${e}`)},15046:function(e,t,n){"use strict";n.d(t,{gr:function(){return c}});var o=n(7653),r=n(72890),i=n(31162);let a=0,l={phase:"idle",navigableTotal:0,totalMatches:0,activeIndex:-1,truncated:!1},s={query:"",count:0,total:0,failed:!1};function c(e){let{hostRef:t,contentKey:n,renderRevision:c,sessionSearchActive:d,documentSearch:u}=e,[m,f]=(0,o.useState)(!1),[p,h]=(0,o.useState)(""),[g,v]=(0,o.useState)(""),[b,x]=(0,o.useState)(0),[w,y]=(0,o.useState)(s),k=(0,o.useRef)(),C=(0,o.useRef)([]),E=(0,o.useRef)(b);E.current=b;let S=(0,o.useRef)("");S.current||(S.current=`dom-text-find:${a++}`),(0,o.useEffect)(()=>{(0,i.Td)()},[]);let _=(0,o.useCallback)(e=>{h(e),x(0)},[]),I=(0,o.useRef)(n);(0,o.useEffect)(()=>{Object.is(I.current,n)||(I.current=n,x(0))},[n]);let M=m?p:"";(0,o.useEffect)(()=>{if(!M.trim()){v("");return}let e=setTimeout(()=>v(M),120);return()=>clearTimeout(e)},[M]);let N=(0,o.useMemo)(()=>u?.search(g,1e3),[u,g]),L=(0,o.useRef)(0);(0,o.useEffect)(()=>{let e=S.current,n=t.current,o={ranges:[],total:0},r=!1;if(n&&g.trim())try{o=function(e,t){let n=arguments.length>2&&void 0!==arguments[2]?arguments[2]:1e3,o=t.trim().toLowerCase();if(!o)return{ranges:[],total:0};let r=[],i=0,a=document.createTreeWalker(e,NodeFilter.SHOW_TEXT,{acceptNode:e=>e.parentElement?.closest('[data-scoped-find-ui="true"], [data-preview-text-selection-ui="true"]')?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT});for(let e=a.nextNode();e;e=a.nextNode()){let t=(e.textContent??"").toLowerCase(),a=0;for(;a<=t.length;){let l=t.indexOf(o,a);if(l<0)break;let s=l+o.length;if(i+=1,r.length<n){let t=document.createRange();t.setStart(e,l),t.setEnd(e,s),r.push(t)}a=Math.max(s,l+1)}}return{ranges:r,total:i}}(n,g)}catch{r=!0}C.current=o.ranges;let a=N?.positions.length??o.ranges.length;if(L.current=a,o.total=N?.total??o.total,y(e=>e.query===g&&e.count===a&&e.total===o.total&&e.failed===r?e:{query:g,count:a,total:o.total,failed:r}),0===a){(0,i.vN)(e);return}let l=Math.min(E.current,a-1);l!==E.current&&x(l);let s=u?void 0:o.ranges[l];(0,i.sR)(e,{matches:o.ranges,active:s?[s]:[]})},[n,t,c,g,N,u]),(0,o.useEffect)(()=>{let e=C.current,t=N?.positions[b],n=e[Math.min(b,e.length-1)];if(void 0!==t&&N){let o=e.filter(e=>{let n=e.startContainer.parentElement?.closest("[data-markdown-source-from]");return n&&Number(n.dataset.markdownSourceFrom)<=t&&t<Number(n.dataset.markdownSourceTo)}),r=o[0]?.startContainer.parentElement?.closest("[data-markdown-source-from]");n=o[b-N.positions.findIndex(e=>e>=Number(r?.dataset.markdownSourceFrom))]}k.current=n,(0,i.nr)(S.current,n?[n]:[])},[b,N,c,g]),(0,o.useEffect)(()=>{if(!m)return;let e=N?.positions[b];if(u&&void 0!==e){u.reveal(e,()=>k.current);return}let n=t.current,o=C.current,r=o[Math.min(b,o.length-1)];n&&r&&function(e,t){let n="function"==typeof e.getBoundingClientRect?e:e.startContainer.parentElement;if(!n)return;let o=n.getBoundingClientRect(),r=t.getBoundingClientRect(),i={top:Math.max(0,t.scrollTop+o.top-r.top-(t.clientHeight-o.height)/2),left:Math.max(0,o.left<r.left||o.right>r.right?t.scrollLeft+o.left-r.left-(t.clientWidth-o.width)/2:t.scrollLeft)};"function"==typeof t.scrollTo?t.scrollTo({...i,behavior:"smooth"}):(t.scrollTop=i.top,t.scrollLeft=i.left)}(r,n)},[b,n,t,m,g,u,N]),(0,o.useEffect)(()=>()=>(0,i.vN)(S.current),[]);let B=(0,o.useCallback)(()=>{let e=L.current;x(t=>0===e?0:(t+1)%e)},[]),R=(0,o.useCallback)(()=>{let e=L.current;x(t=>0===e?0:(t-1+e)%e)},[]),O=m&&p.trim()?w.query!==p?{...l,phase:p===g?"searching":"debouncing"}:w.failed?{...l,phase:"error"}:{phase:"success",navigableTotal:w.count,totalMatches:w.total,activeIndex:w.count>0?Math.min(b,w.count-1):-1,truncated:w.total>w.count}:l;return(0,r.K)("file",!0===d,{setQuery:e=>{_(e),f(e.trim().length>0)},moveMatch:e=>1===e?B():R(),clear:()=>{_(""),f(!1),(0,i.vN)(S.current)}},O),{open:m,setOpen:f,query:p,setQuery:_,matchCount:w.count,activeIndex:b,next:B,previous:R}}},84819:function(e,t,n){"use strict";n.d(t,{N:function(){return i},_:function(){return r}});var o=n(27573);let r="flex min-h-9 min-w-20 items-center justify-center text-sm font-medium leading-5 [--mavis-button-height:36px] [--mavis-button-padding-block:8px] [--mavis-button-padding-inline:12px] [--mavis-radius-control:8px]";function i(e){let{icon:t,title:n,description:r,children:i}=e;return(0,o.jsxs)("div",{className:"flex w-full min-w-0 max-w-[360px] flex-col items-center gap-2",children:[t&&(0,o.jsx)("div",{"aria-hidden":"true",className:"flex size-[52px] shrink-0 items-center justify-center",children:t}),(0,o.jsx)("p",{className:"desktop-text-empty-state-title m-0 max-w-full break-words text-left text-base font-semibold leading-[26px] text-text_default_secondary",children:n}),r&&(0,o.jsx)("p",{className:"desktop-text-empty-state-description m-0 max-w-full break-words text-center text-sm font-normal leading-5 text-text_default_tertiary",children:r}),i]})}},72890:function(e,t,n){"use strict";n.d(t,{K:function(){return a},V:function(){return l}});var o=n(7653),r=n(77575);let i=0;function a(e,t,n,a){let l=(0,o.useRef)("");l.current||(l.current=`${e}-search:${i++}`);let s=(0,o.useRef)(n);s.current=n,(0,o.useEffect)(()=>{if(t)return r.oJ.getState().registerScopeSearch(e,{ownerId:l.current,setQuery:e=>s.current.setQuery(e),moveMatch:e=>s.current.moveMatch(e),clear:()=>s.current.clear()})},[t,e]);let{phase:c,navigableTotal:d,totalMatches:u,activeIndex:m,truncated:f,error:p}=a;return(0,o.useEffect)(()=>{t&&r.oJ.getState().setScopeSearchProjection(e,l.current,{phase:c,navigableTotal:d,totalMatches:u,activeIndex:m,truncated:f,...p?{error:p}:{}})},[t,m,p,e,d,c,u,f]),l.current}function l(e,t,n){return e.trim()?{phase:"success",navigableTotal:t,totalMatches:t,activeIndex:t>0?Math.min(n,t-1):-1,truncated:!1}:{phase:"idle",navigableTotal:0,totalMatches:0,activeIndex:-1,truncated:!1}}},24191:function(e,t,n){"use strict";n.d(t,{X:function(){return i}});var o=n(27573),r=n(7653);n(16229);let i=(0,r.forwardRef)(function(e,t){let{label:n,aiLabel:r,aiIcon:i,onAsk:a,busy:l,disabled:s,aiTitle:c,primaryButtonProps:d,children:u,className:m="",...f}=e;return(0,o.jsxs)("div",{...f,ref:t,className:`office-selection-toolbar ${m}`,role:"toolbar","aria-label":n,"aria-busy":l||void 0,onMouseDown:e=>e.preventDefault(),children:[a&&(0,o.jsxs)("button",{type:"button",className:"office-selection-ai",disabled:l||s,title:c,...d,onClick:e=>{e.preventDefault(),e.stopPropagation(),a()},children:[i," ",r]}),u]})})},16229:function(){}}]);