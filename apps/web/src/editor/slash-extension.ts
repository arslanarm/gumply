/**
 * TipTap extension wiring the `/` trigger to the React menu. The renderer
 * delegates to a ref so the component can re-render without recreating the
 * editor instance.
 */
import { Extension } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import Suggestion, {
  type SuggestionKeyDownProps,
  type SuggestionProps,
} from "@tiptap/suggestion";
import { filterSlashItems, SLASH_ITEMS, type SlashItem } from "./slash-items.js";

const slashPluginKey = new PluginKey("slashMenuSuggestion");

export interface SlashHandlers {
  onStart: (props: SuggestionProps<SlashItem>) => void;
  onUpdate: (props: SuggestionProps<SlashItem>) => void;
  onKeyDown: (props: SuggestionKeyDownProps) => boolean;
  onExit: () => void;
}

export function createSlashExtension(handlers: { current: SlashHandlers }) {
  return Extension.create({
    name: "slashMenu",

    addProseMirrorPlugins() {
      return [
        Suggestion<SlashItem>({
          editor: this.editor,
          pluginKey: slashPluginKey,
          char: "/",
          startOfLine: false,
          // #vcbjketm: names have spaces ("Page preview", "2 columns"), so the
          // query keeps filtering across them, as in Notion.
          allowSpaces: true,
          items: ({ query }) => filterSlashItems(SLASH_ITEMS, query),
          command: ({ editor, range, props }) => {
            props.run(editor, range);
          },
          render: () => ({
            // #vcbjketm: no match closes the menu; while the suggestion stays
            // open (`/` then ordinary words) it must not hang over the text.
            onStart: (props) => (props.items.length > 0 ? handlers.current.onStart(props) : handlers.current.onExit()),
            onUpdate: (props) => (props.items.length > 0 ? handlers.current.onUpdate(props) : handlers.current.onExit()),
            onKeyDown: (props) => handlers.current.onKeyDown(props),
            onExit: () => handlers.current.onExit(),
          }),
        }),
      ];
    },
  });
}
