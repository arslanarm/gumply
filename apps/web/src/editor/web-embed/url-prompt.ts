/** The editor registers how the `/web` slash item asks for a URL. */
type Ask = (onUrl: (url: string) => void) => void;

let ask: Ask | null = null;

export function setWebEmbedUrlPrompt(next: Ask | null): void {
  ask = next;
}

/** Ask for a web address; `onUrl` gets a URL that passed `webEmbedUrl`. */
export function requestWebEmbedUrl(onUrl: (url: string) => void): void {
  ask?.(onUrl);
}
