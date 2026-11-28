// One large pop-up at a time. Going deeper pushes a view; Back or Esc returns; a click outside closes everything.
const dlg = () => document.getElementById("popup") as HTMLDialogElement;
const body = () => document.getElementById("popup-body") as HTMLElement;
const backBtn = () => document.getElementById("popup-back") as HTMLButtonElement;
const snacks = () => document.getElementById("snacks") as HTMLElement;

export interface View {
  render: () => HTMLElement | Promise<HTMLElement>;
  // A live view is redrawn when new data arrives. Views with forms stay still so typing is never lost.
  live?: boolean;
  // A view that keeps its own DOM (so focus and typing survive) refreshes itself when new data arrives.
  update?: () => void;
  narrow?: boolean;
}

const stack: View[] = [];
let drawId = 0;

async function draw(keepScroll = false): Promise<void> {
  const view = stack[stack.length - 1];
  if (!view) return;
  const id = ++drawId;
  const content = await view.render();
  if (id !== drawId) return; // a newer navigation won
  const top = dlg().scrollTop;
  dlg().classList.toggle("narrow", Boolean(view.narrow));
  backBtn().hidden = stack.length < 2;
  body().replaceChildren(content);
  dlg().scrollTop = keepScroll ? top : 0;
  if (!dlg().open) {
    dlg().showModal();
    dlg().append(snacks());
  }
}

export const popupIsOpen = (): boolean => dlg().open;

export function openPopup(view: View): Promise<void> {
  stack.length = 0;
  stack.push(view);
  return draw();
}

export function pushPopup(view: View): Promise<void> {
  stack.push(view);
  return draw();
}

export function closePopup(): void {
  stack.length = 0;
  drawId++;
  if (dlg().open) dlg().close();
  document.body.append(snacks());
}

export function backPopup(): void {
  stack.pop();
  if (stack.length === 0) closePopup();
  else void draw();
}

// Replaces the current view, keeping what is behind it (the next question of an interview).
export function swapPopup(view: View): Promise<void> {
  stack[stack.length - 1] = view;
  return draw();
}

export function refreshPopup(): void {
  const view = stack[stack.length - 1];
  if (!view || !dlg().open) return;
  if (view.update) view.update();
  else if (view.live) void draw(true).catch(() => undefined);
}

export function wirePopup(): void {
  backBtn().addEventListener("click", backPopup);
  document.getElementById("popup-close")!.addEventListener("click", closePopup);
  dlg().addEventListener("cancel", (e) => {
    e.preventDefault();
    backPopup();
  });
  // Close on a backdrop click only when the press ALSO started on the backdrop: a drag that starts inside (a box selection on a canvas)
  // and ends past its edge fires its click on the dialog (the nearest common ancestor) and closed the whole view (found 2026-11-20, Definition View).
  let downOnBackdrop = false;
  dlg().addEventListener("pointerdown", (e) => { downOnBackdrop = e.target === dlg(); });
  dlg().addEventListener("click", (e) => {
    if (e.target === dlg() && downOnBackdrop) closePopup();
    downOnBackdrop = false;
  });
}
