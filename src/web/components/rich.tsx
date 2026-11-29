import { Fragment, type ComponentChildren } from 'preact';

/**
 * Renders a translated message whose {placeholders} are elements, such as a
 * link inside a sentence. Translate the message first with its plain-text
 * values; the placeholders named in `parts` are left in place by translate().
 */
export function Rich({ text, parts }: { text: string; parts: Record<string, ComponentChildren> }) {
  const pieces = text.split(/(\{\w+\})/g);
  return (
    <>
      {pieces.map((piece, index) => {
        const name = /^\{(\w+)\}$/.exec(piece)?.[1];
        return (
          <Fragment key={index}>
            {name !== undefined && name in parts ? parts[name] : piece}
          </Fragment>
        );
      })}
    </>
  );
}
