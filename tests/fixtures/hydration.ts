import { readFileSync } from 'node:fs';
import path from 'node:path';

export const signedInIds = Array.from(
  { length: 21 },
  (_, i) => 'vid' + String(i + 1).padStart(8, '0'),
);
export const shell = readFileSync(
  path.join(import.meta.dirname, 'youtube/2026-12-28-hydration.html'),
  'utf8',
).replace(/<ytd-rich-item-renderer>[\s\S]*?<\/ytd-rich-item-renderer>/, (card) =>
  signedInIds
    .map((id, i) =>
      card
        .replaceAll('vid00000001', id)
        .replace('/@demo1', '/@demo' + (i + 1))
        .replaceAll(' 1<', ' ' + (i + 1) + '<'),
    )
    .join('\n'),
);

// Runs inside the fixture page, including the hook-free ZIP test.
export function mountHome() {
  const template = document.querySelector<HTMLTemplateElement>('#home')!;
  document.querySelector('ytd-app')!.append(template.content.cloneNode(true));
}

// Replace the signed-in grid's contents, including node identity and boundary.
export function replaceFeed({first,count}:{first:number;count:number}) {
 const contents=document.querySelector('#contents')!;
 const sample=contents.querySelector('ytd-rich-item-renderer')!;
 const cards=Array.from({length:count},(_,i)=>{
  const card=sample.cloneNode(true) as Element;
  card.removeAttribute('class');
  card.querySelectorAll('[data-newhome-ui]').forEach(node=>node.remove());
  for(const a of card.querySelectorAll('a[href^="/watch"]')) a.setAttribute('href','/watch?v=vid'+String(first+i).padStart(8,'0'));
  return card;
 });
 contents.replaceChildren(...cards,document.createElement('ytd-continuation-item-renderer'));
}
