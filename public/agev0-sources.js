export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function sourceDetails(sources, label = 'View sources') {
  const details = element('details', undefined, 'age-sources');
  details.append(element('summary', label + ' (' + sources.length + ')'));
  const list = element('ul');
  for (const source of sources) {
    const item = element('li');
    item.append(element('strong', source.label + (source.location ? ' · ' + source.location : '')), element('p', source.excerpt));
    if (source.url) {
      const link = element('a', 'View post on X ↗');
      link.href = source.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      item.append(link);
    }
    list.append(item);
  }
  details.append(list);
  return details;
}
