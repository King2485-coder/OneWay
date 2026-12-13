/** Route direct image requests before the text model. Quoted examples, instructions
 * about prompts, and explanatory questions stay in chat. No model-produced code runs. */
export type ImageIntent = { action: "chat" } | { action: "create"; needsDescription: boolean } | { action: "edit"; needsDescription: false };
export function imageIntent(input: string, hasImage = false): ImageIntent {
  let text=input.trim().toLowerCase().replace(/[’‘]/g,"'").replace(/\s+/g," ");
  if (/^["'`>]/.test(text)) return {action:"chat"};
  text=text.replace(/^please\s+/,"").replace(/^(?:(?:can|could|would|will) you |(?:i want|i need|i'd like|i would like) (?:you to |to )?)/,"").replace(/^please\s+/,"").replace(/^help me (?:to )?/,"");
  if (/^(?:don't|do not|never|stop|avoid|how|why|explain|write|describe|tell|what)\b/.test(text))return {action:"chat"};
  const hasReference=/\b(?:it|this|that|image|picture|photo|background|colou?r|lighting|brightness|contrast|saturation)\b/.test(text);
  const protectedTopic=/\b(?:account|password|email|contact|cart|order|topic|subject|settings|website|document|report)\b/.test(text);
  if(hasImage&&!protectedTopic&&((hasReference&&/^(?:edit|change|modify|update|recolor|make|add|remove|replace)\b/.test(text))||/^(?:crop|rotate|flip|brighten|darken)\b/.test(text)))return {action:"edit",needsDescription:false};
  const nouns="(?:images?|pictures?|photos?|illustrations?|logos?|icons?|posters?|sketch(?:es)?|artwork|banners?|portraits?|wallpapers?|graphics?|diagrams?)";
  const command=new RegExp("^(?:create|generate|make|render|design|produce)\\s+(?:me\\s+)?(?:(?:a|an|the|some)\\s+)?([a-z-]+\\s+){0,3}?"+nouns+"\\b");
  const desire=new RegExp("^(?:(?:a|an|some)\\s+)?(?:[a-z-]+\\s+){0,3}?"+nouns+"\\b");
  const match=command.exec(text)||(/^(?:i want|i need|i'd like|i would like)\b/.test(input.trim().toLowerCase().replace(/[’‘]/g,"'"))?desire.exec(text):null);
  if(match) {
    const subject=match[0],tail=text.slice(subject.length).trim();
    if (/\b(?:website|site|document|report|pdf|word|code|prompt|tutorial|explanation|description|instructions|list|story|poem)\b/.test(subject))return {action:"chat"};
    if (/^(?:generation\s+)?(?:prompt|description|instructions|tutorial|code|api|model|generator)\b/.test(tail))return {action:"chat"};
    return {action:"create",needsDescription:!tail.replace(/^(?:of|for|please|directly)\b\s*/g,"").replace(/[?!.:]/g,"").trim()};
  }
  if (/^(?:draw|paint|illustrate)\b/.test(text)&&!/^(?:draw (?:a )?(?:conclusion|comparison|attention|on\b)|paint (?:a room|the wall))/.test(text)) {
    return {action:"create",needsDescription:!text.replace(/^(?:draw|paint|illustrate)(?: me)?\s*/,"").replace(/[?!.]/g,"").trim()};
  }
  return {action:"chat"};
}

export function resolveImageRequest(messages: readonly {role:string;content:string}[], hasImage=false) {
 const latest=messages.at(-1)?.content||"";let prompt=latest,intent=imageIntent(latest,hasImage);
 const question=/^(?:please\s+)?(?:(?:can|could|would|will) you|do you|are you)\b/i.test(latest.trim());
 if(intent.action==="create"&&intent.needsDescription&&!question){
  for(const message of messages.slice(0,-1).reverse()){
   if(message.role!=="user")continue;const previous=imageIntent(message.content,false);
   if(previous.action==="create"&&!previous.needsDescription){prompt=message.content;intent=previous;break;}
  }
 }
 return {intent,prompt};
}
