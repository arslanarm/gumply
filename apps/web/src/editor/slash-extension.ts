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
import { filterSlashItems, SLASH_ITEMS, type GroupedSlashItem as SlashItem } from "./slash-items.js";

const slashPluginKey = new PluginKey("slashMenuSuggestion");

export interface SlashHandlers {
  onStart: (props: SuggestionProps<SlashItem>) => void;
  onUpdate: (props: SuggestionProps<SlashItem>) => void;
  onKeyDown: (props: SuggestionKeyDownProps) => boolean;
  onExit: () => void;
}

export function createSlashExtension(handlers: { current: SlashHandlers }) {
  // #vcbjketm: Escape dismisses this suggestion until its run ends. Without it
  // the plugin stays active across spaces and the next keystroke reopens it.
  let dismissedFrom: number | null = null;
  return Extension.create({
    name: "slashMenu",
    // #gdk8rv3n: ahead of the editor's own keys (ArrowUp to the title on the first line), so the
    // open menu gets ↑/↓/Enter first. It lets every key through when no menu is showing.
    priority: 1000,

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
          render: () => {
            // #vcbjketm: no match closes the menu; while the suggestion stays
            // open (`/` then ordinary words) it must not hang over the text.
            const show = (props: SuggestionProps<SlashItem>, handler: (props: SuggestionProps<SlashItem>) => void) => {
              if (dismissedFrom === props.range.from || props.items.length === 0) handlers.current.onExit();
              else handler(props);
            };
            return {
              onStart: (props) => show(props, handlers.current.onStart),
              onUpdate: (props) => show(props, handlers.current.onUpdate),
              onKeyDown: (props) => {
                // #vcbjketm: Escape keeps this suggestion closed for the rest
                // of the run (the plugin is still active over the line). Only
                // take Escape while the menu is showing; otherwise let it through.
                if (props.event.key === "Escape") {
                  if (!handlers.current.onKeyDown(props)) return false;
                  dismissedFrom = props.range.from;
                  return true;
                }
                return handlers.current.onKeyDown(props);
              },
              // The run ended (a new line, a deleted trigger…): Escape no longer sticks.
              onExit: () => {
                dismissedFrom = null;
                handlers.current.onExit();
              },
            };
          },
        }),
      ];
    },
  });
}
