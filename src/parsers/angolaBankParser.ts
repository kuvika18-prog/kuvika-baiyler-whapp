import type { ParsedAngolaReceipt } from "../types/receipt.js";
const BANKS: Record<string,{code:string;name:string}> = {
 "0040":{code:"BAI",name:"Banco Angolano de Investimentos"},"0006":{code:"BFA",name:"Banco de Fomento Angola"},
 "0055":{code:"ATL",name:"Banco Millennium Atlântico"},"0051":{code:"BIC",name:"Banco BIC"},
 "0044":{code:"OUTRO",name:"Banco Sol"},"0047":{code:"OUTRO",name:"Banco Keve"},"0004":{code:"OUTRO",name:"BPC"},
 "0059":{code:"OUTRO",name:"Caixa Angola"},"0060":{code:"OUTRO",name:"Standard Bank Angola"},"0066":{code:"OUTRO",name:"Banco Yetu"},
 "0052":{code:"OUTRO",name:"BNI"},"0064":{code:"OUTRO",name:"Banco Prestígio"}
};
export function normalizeIban(value:string):string{return value.replace(/[\s.-]/g,"").toUpperCase();}
export function isValidIban(value:string):boolean{
 const iban=normalizeIban(value); if(!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(iban)||iban.length<15||iban.length>34)return false;
 const rearranged=iban.slice(4)+iban.slice(0,4);let remainder=0;
 for(const char of rearranged){const digits=/[A-Z]/.test(char)?String(char.charCodeAt(0)-55):char;for(const digit of digits)remainder=(remainder*10+Number(digit))%97;}
 return remainder===1;
}
function firstMatch(text:string,patterns:RegExp[]):string|null{for(const pattern of patterns){const match=text.match(pattern);if(match?.[1])return match[1].trim();}return null;}
export function parseAngolaBankReceipt(text:string):ParsedAngolaReceipt{
 const compact=text.replace(/\u00a0/g," ").replace(/\s+/g," ");
 const rawIban=firstMatch(compact,[/\b(AO\s?\d{2}(?:[\s-]?\d){21})\b/i,/\bIBAN\s*[:\-]?\s*(AO[\d\s]{23,30})/i]);
 const destinationIban=rawIban?normalizeIban(rawIban):null;const bank=destinationIban?BANKS[destinationIban.slice(4,8)]:undefined;
 const rawAmount=firstMatch(compact,[/(?:Montante|Valor|Total)\s*[:\-]?\s*([\d. ]+(?:,\d{2})?)\s*(?:Kz|AKZ|AOA)?/i,/([\d. ]+,\d{2})\s*(?:Kz|AKZ|AOA)\b/i]);
 let amount:number|null=null;if(rawAmount){const n=Number(rawAmount.replace(/\s/g,"").replace(/\./g,"").replace(",", "."));if(Number.isFinite(n)&&n>0)amount=n;}
 const reference=firstMatch(compact,[/(?:N(?:[úu]mero)?\s*(?:da\s*)?Opera(?:ç|c)[ãa]o|Refer[eê]ncia|ID\s*(?:da\s*)?Transa(?:ç|c)[ãa]o)\s*[:#\-]?\s*([A-Z0-9-]{5,40})/i,/\b(?:TRX|TXN)[- ]?([A-Z0-9-]{6,32})\b/i]);
 const originatorName=firstMatch(text,[/(?:Ordenante|Titular|Nome\s+do\s+ordenante|De)\s*[:\-]\s*([A-ZÀ-Ü][A-ZÀ-Ü' -]{4,70})/i]);
 const dateValue=firstMatch(compact,[/(?:Data(?:\s+da\s+opera(?:ç|c)[ãa]o)?|Data\/Hora)\s*[:\-]?\s*(\d{2}[/-]\d{2}[/-]\d{4}(?:\s+\d{2}:\d{2}(?::\d{2})?)?)/i]);
 let transactionAt:string|null=null;if(dateValue){const m=dateValue.match(/^(\d{2})[/-](\d{2})[/-](\d{4})(?:\s+(\d{2}:\d{2}(?::\d{2})?))?$/);if(m){const [,d,mo,y,t="00:00:00"]=m;const date=new Date(`${y}-${mo}-${d}T${t.length===5?t+":00":t}+01:00`);if(!Number.isNaN(date.getTime()))transactionAt=date.toISOString();}}
 const originatorPhoneRaw=firstMatch(compact,[/(?:Telem[oó]vel|Telefone|Contacto|Contato|N[uú]mero\\s+(?:do\\s+)?(?:pagador|ordenante|origem)|N[ºo.]\\s*(?:do\\s+)?(?:pagador|ordenante))\\s*[:\\-]?\\s*(\\+?\\d[\\d\\s().-]{7,19})/i]);
 const originatorPhone=originatorPhoneRaw?originatorPhoneRaw.replace(/[\\s().-]/g,""):null;
 const upper=compact.toUpperCase();const paymentMethod=upper.includes("MULTICAIXA")||upper.includes("EXPRESS")?"multicaixa_express":upper.includes("DEPÓSITO")||upper.includes("DEPOSITO")?"deposito":upper.includes("TRANSFER")?"transferencia":"outro";
 return {bankCode:bank?.code??"OUTRO",bankName:bank?.name??"Banco não identificado",amount,reference,destinationIban,originatorName,originatorPhone,transactionAt,paymentMethod};
}