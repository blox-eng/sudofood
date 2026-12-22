// The API's photo route answers a card-size copy, so a photo its cook deletes or hides stops loading with it.
export function rendition(url: string, width: 320 | 640): string {
  if (width !== 320 && width !== 640) throw new Error(`No ${width}px rendition: only 320 and 640 exist.`);
  return `${url}?w=${width}`;
}
