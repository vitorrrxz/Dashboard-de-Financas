import { useHideValues } from '../hooks/useHideValues';
import { hideMoney, parseAssistantText, splitBold } from '../utils/assistantText';

function Line({ text }: { text: string }) {
  return splitBold(text).map((part, i) => (part.bold ? <strong key={i} className="font-bold">{part.text}</strong> : part.text));
}

/** O texto da resposta: parágrafos, listas e negrito, com os valores escondidos se o olho estiver fechado. */
export function AssistantText({ text }: { text: string }) {
  const [hidden] = useHideValues();
  return (
    <div className="space-y-3 text-sm leading-6 text-white break-words">
      {parseAssistantText(hidden ? hideMoney(text) : text).map((block, i) => {
        if (block.kind === 'paragraph') {
          return <p key={i}>{block.lines.map((line, j) => <span key={j} className="block"><Line text={line} /></span>)}</p>;
        }
        const List = block.ordered ? 'ol' : 'ul';
        return (
          <List key={i} className={`${block.ordered ? 'list-decimal' : 'list-disc'} pl-5 space-y-1 marker:text-textMuted`}>
            {block.items.map((item, j) => <li key={j}><Line text={item} /></li>)}
          </List>
        );
      })}
    </div>
  );
}
