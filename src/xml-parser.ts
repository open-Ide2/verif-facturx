/**
 * Parseur XML leger zero-dependance compatible Node.js et Cloudflare Workers.
 * Gere les espaces de noms (acces par nom local), attributs, CDATA, entites et commentaires.
 */

export interface XmlNode {
  tag: string;
  localName: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

function decodeEntities(input: string): string {
  return input
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&amp;/g, '&');
}

function stripPrefix(name: string): string {
  const idx = name.indexOf(':');
  return idx === -1 ? name : name.slice(idx + 1);
}

function parseAttributes(attrStr: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrStr)) !== null) {
    const key = m[1];
    const val = m[2] ?? m[3] ?? '';
    if (key) {
      attrs[key] = decodeEntities(val);
      const local = stripPrefix(key);
      if (local !== key && !(local in attrs)) {
        attrs[local] = decodeEntities(val);
      }
    }
  }
  return attrs;
}

export function parseXml(raw: string): { root: XmlNode | null; error?: string } {
  const xml = raw.replace(/^\uFEFF/, '').trim();
  if (!xml || !xml.includes('<')) {
    return { root: null, error: 'Contenu XML vide ou invalide.' };
  }

  const cleaned = xml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '');

  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;

  const tokenRe = /<!\[CDATA\[([\s\S]*?)\]\]>|<(\/)?([A-Za-z_][\w:.-]*)([^>]*?)(\/)?>|([^<]+)/g;
  let m: RegExpExecArray | null;

  while ((m = tokenRe.exec(cleaned)) !== null) {
    const cdata = m[1];
    const isClosing = m[2] === '/';
    const tagName = m[3];
    const attrRaw = m[4] ?? '';
    const isSelfClosing = m[5] === '/';
    const textChunk = m[6];

    if (cdata !== undefined) {
      const top = stack[stack.length - 1];
      if (top) top.text += cdata;
      continue;
    }

    if (textChunk !== undefined) {
      const top = stack[stack.length - 1];
      if (top && textChunk.trim().length > 0) {
        top.text += decodeEntities(textChunk);
      }
      continue;
    }

    if (!tagName) continue;

    if (isClosing) {
      const top = stack.pop();
      if (!top) {
        return { root: null, error: `Balise fermante inattendue </${tagName}>.` };
      }
      if (top.tag !== tagName && top.localName !== stripPrefix(tagName)) {
        return {
          root: null,
          error: `Balise mal imbriquee : ouverture <${top.tag}> fermee par </${tagName}>.`,
        };
      }
      top.text = top.text.trim();
    } else {
      const node: XmlNode = {
        tag: tagName,
        localName: stripPrefix(tagName),
        attrs: parseAttributes(attrRaw),
        children: [],
        text: '',
      };
      const parent = stack[stack.length - 1];
      if (parent) {
        parent.children.push(node);
      } else if (!root) {
        root = node;
      }
      if (!isSelfClosing) {
        stack.push(node);
      }
    }
  }

  if (stack.length > 0) {
    const unclosed = stack[stack.length - 1]?.tag ?? 'unknown';
    return { root: null, error: `XML tronque : balise <${unclosed}> non fermee.` };
  }

  if (!root) {
    return { root: null, error: 'Aucun element racine XML trouve.' };
  }

  return { root };
}

export function child(node: XmlNode | null | undefined, localName: string): XmlNode | undefined {
  if (!node) return undefined;
  return node.children.find((c) => c.localName === localName);
}

export function children(node: XmlNode | null | undefined, localName: string): XmlNode[] {
  if (!node) return [];
  return node.children.filter((c) => c.localName === localName);
}

export function pathNode(node: XmlNode | null | undefined, path: string): XmlNode | undefined {
  let cur: XmlNode | undefined = node ?? undefined;
  for (const part of path.split('/')) {
    if (!part) continue;
    cur = child(cur, part);
    if (!cur) return undefined;
  }
  return cur;
}

export function pathText(node: XmlNode | null | undefined, path: string): string | undefined {
  const found = pathNode(node, path);
  const t = found?.text.trim();
  return t && t.length > 0 ? t : undefined;
}

export function pathAll(node: XmlNode | null | undefined, path: string): XmlNode[] {
  if (!node) return [];
  let current: XmlNode[] = [node];
  for (const part of path.split('/')) {
    if (!part) continue;
    const next: XmlNode[] = [];
    for (const item of current) {
      for (const c of item.children) {
        if (c.localName === part) next.push(c);
      }
    }
    current = next;
    if (current.length === 0) break;
  }
  return current;
}
