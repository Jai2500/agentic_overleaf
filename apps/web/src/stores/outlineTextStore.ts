import { create } from 'zustand';

interface OutlineTextState {
  fileId: string | null;
  text: string;
  setOutlineText: (fileId: string | null, text: string) => void;
}

/**
 * Isolated store for debounced active `.tex` content used exclusively by LeftNavPane's
 * outline parser so typing in LatexEditor never triggers ProjectWorkspace re-renders.
 */
export const useOutlineTextStore = create<OutlineTextState>((set) => ({
  fileId: null,
  text: '',
  setOutlineText: (fileId, text) =>
    set((state) => (state.fileId === fileId && state.text === text ? state : { fileId, text })),
}));
