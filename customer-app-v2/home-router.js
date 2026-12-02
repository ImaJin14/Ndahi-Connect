import { escapeHtml as h } from "/shared/safe-html.js";
import { runButton } from "/shared/pending.js";
import { formValues } from "./compat.js";
import { mountHomeWisp, mountHomeWispNeeded } from "./home-wisp-router.js";

const api=window.NDAHI_CONFIG.apiUrl,$=q=>document.querySelector(q);
const words={
 en:{back:"Account dashboard",loading:"Checking your Home connection…",disabled:"Home router enrollment is not enabled yet.",title:"One allowance for your home",explain:"All devices behind your WISP router share upload and download data. There is no household device-count limit and no configured household speed cap. Available speed depends on signal, congestion and network capacity.",
 setup:"Set up your WISP router",steps:"In your router's own interface, choose WISP / Hotspot Router (NAT) mode and select NDAHI Connect as upstream Wi-Fi. Configure a separate private LAN, using its Wi-Fi, Ethernet or a LAN access point. Connect this device through that private LAN before linking. A printed label MAC may differ from the upstream Wi-Fi identity; you do not need to type either.",
 compatTitle:"Use any WISP/NAT router",compatNetwork:"Choose a wireless WAN / WISP router mode with NAT and a separate private LAN/DHCP subnet. A plain bridge or repeater does not share a Home connection.",compatWifi:"Use the router’s own private Wi-Fi, wired LAN devices, or a separate private access point connected to its LAN. Set the private Wi-Fi password in that device’s settings.",compatIdentity:"Keep the upstream Wi-Fi address stable. If you change it, use Link / replace Home router. Setup guidance is vendor-neutral; the local sign-in verifies the upstream connection, not the router brand or private LAN.",direct:"Direct-device access",home:"Home router",link:"Link / replace Home router",local:"Continue to local gateway sign-in",confirm:"Confirm household connection",ownership:"This router uses WISP/NAT with a private LAN. I am connected through it and want to link it to my account.",name:"Router display name",pin:"Account PIN, or use a passkey below",passkey:"Verify with passkey",assign:"Use bundle for Home",switch:"Switch bundle to direct access",revoke:"Unlink Home router",refresh:"Refresh status",retry:"Retry synchronization",renew:"Renew bundle",buy:"Purchase a bundle",payer:"Mobile Money number",network:"Payment network",pay:"Pay",paid:"Payment confirmed — activation pending. Do not pay again.",pending:"Waiting for router confirmation. Do not pay again.",shared:"Shared remaining data",validity:"Valid until",updated:"Usage last updated",unnamed:"No router linked",stale:"Last recorded usage; current consumption is not confirmed.",select:"Choose a bundle",check:"Check payment",noBundle:"No bundle assigned",receipt:"View payments and receipts",setupNotice:"NDAHI cannot edit your router's private Wi-Fi credentials. Use its own interface.",confirmPrompt:"Finish local gateway sign-in, then confirm below. The temporary sign-in allows only required portal and payment destinations.",confirmed:"Router link confirmed. Choose an eligible bundle or purchase one.",active:"Active",expired:"Expired",exhausted:"Data exhausted",connected:"Router authorization confirmed",activation_pending:"Payment confirmed — activation pending",accounting_review:"Usage reconciliation needs support review; do not pay again.",revoked:"Authorization revoked",error:"The action could not be completed.",chooseMode:"Choose how this bundle connects",history:"Review payment status in your account before starting another payment."},
 fr:{back:"Tableau de bord",loading:"Vérification du routeur…",disabled:"L'inscription NDAHI Home n'est pas encore activée.",title:"Un forfait partagé à la maison",explain:"Tous les appareils derrière le routeur WISP partagent les données envoyées et reçues. Aucune limite du nombre d'appareils du foyer et aucun débit plafonné configuré. Le débit disponible dépend du signal, de la congestion et de la capacité du réseau.",
 setup:"Configurer votre routeur WISP",steps:"Dans l'interface du routeur, choisissez WISP / Hotspot Router (NAT), puis NDAHI Connect comme Wi-Fi amont. Configurez un LAN privé distinct avec son Wi-Fi, Ethernet ou un point d'accès LAN. Connectez cet appareil via ce LAN privé avant l'association. L'adresse MAC de l'étiquette peut différer de celle du Wi-Fi amont : ne saisissez aucune des deux.",
 compatTitle:"Utilisez un routeur WISP/NAT de toute marque",compatNetwork:"Choisissez un mode WAN sans fil / routeur WISP avec NAT et un réseau LAN/DHCP privé distinct. Un simple pont ou répéteur ne partage pas une connexion du foyer.",compatWifi:"Utilisez le Wi-Fi privé du routeur, des appareils LAN câblés ou un point d’accès privé relié à son LAN. Définissez le mot de passe Wi-Fi dans les réglages de cet appareil.",compatIdentity:"Gardez l’adresse Wi-Fi amont stable. Si elle change, utilisez Associer / remplacer le routeur. Le guide ne dépend pas de la marque ; la connexion locale vérifie la liaison amont, pas la marque ou le LAN privé.",direct:"Accès direct des appareils",home:"Routeur du foyer",link:"Associer / remplacer le routeur",local:"Continuer vers la connexion locale",confirm:"Confirmer l'association",ownership:"Ce routeur utilise WISP/NAT avec un LAN privé. Je suis connecté via ce routeur et souhaite l'associer à mon compte.",name:"Nom du routeur",pin:"Code PIN du compte, ou utilisez une clé d’accès ci-dessous",passkey:"Vérifier avec une clé d'accès",assign:"Utiliser le forfait pour le foyer",switch:"Passer à l'accès direct",revoke:"Dissocier le routeur",refresh:"Actualiser",retry:"Réessayer la synchronisation",renew:"Renouveler le forfait",buy:"Acheter un forfait",payer:"Numéro Mobile Money",network:"Réseau de paiement",pay:"Payer",paid:"Paiement confirmé — activation en attente. Ne payez pas à nouveau.",pending:"Confirmation du routeur en attente. Ne payez pas à nouveau.",shared:"Données restantes partagées",validity:"Valable jusqu'au",updated:"Dernière mesure",unnamed:"Aucun routeur associé",stale:"Dernières données enregistrées ; consommation actuelle non confirmée.",select:"Choisir un forfait",check:"Vérifier le paiement",noBundle:"Aucun forfait associé",receipt:"Paiements et reçus",setupNotice:"NDAHI ne peut pas modifier le Wi-Fi privé du routeur. Utilisez son interface.",confirmPrompt:"Terminez la connexion locale, puis confirmez ci-dessous. Cette connexion temporaire autorise uniquement les destinations du portail et de paiement nécessaires.",confirmed:"Routeur associé. Choisissez un forfait disponible ou achetez-en un.",active:"Actif",expired:"Expiré",exhausted:"Données épuisées",connected:"Autorisation confirmée par le routeur",activation_pending:"Paiement confirmé — activation en attente",accounting_review:"Vérification de consommation requise ; ne payez pas à nouveau.",revoked:"Autorisation révoquée",error:"L'action n'a pas pu être effectuée.",chooseMode:"Choisir le mode d'accès",history:"Vérifiez le paiement dans votre compte avant d'en démarrer un autre."}
};
let language=new URLSearchParams(location.search).get("lang")==="fr"?"fr":"en",csrf="",info,account,paymentId;
const t=key=>words[language][key]||key, post=(path,input)=>call(path,{method:"POST",body:JSON.stringify(input)});
// The Home WISP view (#351) has no status line of this page's own.
const message=text=>{const node=$("#homeMessage");if(node)node.textContent=text;};
async function call(path,options={}){
 const {allowAnonymous,...requestOptions}=options;
 const response=await fetch(api+path,{credentials:"include",...requestOptions,headers:{"content-type":"application/json",...(csrf?{"x-csrf-token":csrf}:{}),...(options.headers||{})}}),data=await response.json();
 if(response.status===401 && !allowAnonymous && data.code!=="VERIFICATION_FAILED"){location.href="/login";throw Error("Sign in required.");}
 if(!response.ok)throw Object.assign(Error(data.error||t("error")),{status:response.status});return data;
}
function renderSetup(){
 $("#homeSetup").innerHTML=`<h2>${h(t("setup"))}</h2><p>${h(t("steps"))}</p><p>${h(t("setupNotice"))}</p><section id="homeCompatibility"><h3>${h(t("compatTitle"))}</h3><ul><li>${h(t("compatNetwork"))}</li><li>${h(t("compatWifi"))}</li><li>${h(t("compatIdentity"))}</li></ul></section><p><a href="/dashboard#payments">${h(t("receipt"))}</a></p>`;
}
function render(){
 // A Home WISP Unlimited bundle gets the PhoneHomeRouter page (#351).
 if(info.homeWisp){mountHomeWisp(document.querySelector("main"),{info,post,refresh,loginUrl:window.NDAHI_CONFIG.hotspotLoginUrl});return;}
 // Only Home WISP Unlimited registers or uses a router (owner, 2 Dec): without
 // one running or waiting, what it is and Buy, or a registered router whose
 // Home WISP ended and Renew. The older NDAHI Home linking page isn't offered.
 mountHomeWispNeeded(document.querySelector("main"),{info});return;
}
async function refresh(){info=await call("/api/account/home");render();if((info.bundle && info.bundle.authorization)==="connected")message("");}
async function guard(fn){try{await fn();}catch(error){message(error.message||t("error"));}}
document.querySelectorAll("[data-language]").forEach(b=>b.onclick=()=>{language=b.dataset.language;message("");if(info)render();else guard(registration);});
message(t("loading"));
async function boot(){
 try{account=await call("/api/account/dashboard",{allowAnonymous:true});csrf=account.csrfToken;try{paymentId=sessionStorage.getItem("ndahi-home-payment");}catch{}await refresh();message("");}
 catch(error){if(error.status===401)await registration();else message(error.message);}
}
async function registration(){
 renderSetup();
 const config=await call("/api/home/config",{allowAnonymous:true});
 $("#homeStatus").setAttribute("aria-busy","false");
 if(!config.enabled){$("#homeStatus").textContent=t("disabled");return;}
 const fr=language==="fr";
 $("#homeStatus").innerHTML=`<h2>${fr?"Créer un compte pour NDAHI Home":"Create an account for NDAHI Home"}</h2><p><a href="/login">${fr?"Compte existant : se connecter":"Existing account: sign in"}</a></p><form id="homeRegister"><label>${fr?"Nom":"Name"}<input name="name" maxlength="100" autocomplete="name"></label><label>${fr?"Numéro de compte (Cameroun)":"Account number (Cameroon)"}<input name="phone" inputmode="tel" autocomplete="tel" required></label><label>PIN<input name="pin" type="password" inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="new-password" required></label><label>${fr?"Confirmer le PIN":"Confirm PIN"}<input name="confirmPin" type="password" inputmode="numeric" pattern="[0-9]{4,6}" maxlength="6" autocomplete="new-password" required></label><button>${fr?"Créer un compte":"Create account"}</button></form><p>${fr?"Cette inscription ne vérifie pas la propriété du numéro de téléphone.":"Registration does not verify ownership of the phone number."}</p>`;
 $("#homeActions").textContent=t("steps");message("");
 $("#homeRegister").onsubmit=e=>{e.preventDefault();runButton(e.submitter || e.target.querySelector('button[type="submit"], button:not([type])'),t("pending"),()=>guard(async()=>{await post("/api/account/home/register",formValues(e.target));await boot();}));};
}
void guard(boot);
// Keep unfinished forms stable: refresh is explicit, and polling updates status
// text only. Never rerender a PIN/payment form while the customer is typing.
setInterval(()=>{if(document.hidden||!info||(document.activeElement && document.activeElement.matches("input,select")))return;call("/api/account/home").then(next=>{
  // Home WISP (#351): redraw only when its state changes, never during "Router found".
  const key=x=>JSON.stringify([x.homeWisp,x.link&&x.link.identifierTail,x.homeWispEndedAt,x.enabled]),changed=key(next)!==key(info);info=next;
  if(changed && !new URLSearchParams(location.search).has("enrollment"))render();}).catch(()=>{});},15000);
