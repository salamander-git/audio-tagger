/** Keep periodic playback refreshes from rewriting unchanged DOM state. */
export const write = (node, property, value) => { if (node[property] !== value) node[property] = value; };
export const attribute = (node, key, value) => { if (node.getAttribute(key) !== value) node.setAttribute(key, value); };
