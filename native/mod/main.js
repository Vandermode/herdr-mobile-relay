import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { theme } from "herdr";
import { openBridge } from "./bridge.js";

const providers = {codex:"Codex", claude:"Claude Code", agy:"Antigravity"};
const clean = text => String(text ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,"");
const identity = s => s ? [s.revision, s.target?.terminal, s.target?.generation].join("/") : "";
const addr = s => ({revision:s.revision, terminal:s.target?.terminal, generation:s.target?.generation});
function button(t, id, label, action) {
  return div().id(id).rounded(5).px(9).py(5).bg(t.surface).text_color(t.foreground)
    .border_1().border_color(t.border).cursor_pointer().hover(s => s.bg(t.hover))
    .on_click((_e,cx) => action(cx)).child(label);
}
export default class RemoteControl extends View {
  init(_props,cx) {
    this.conn = null; this.state = null; this.pending = false; this.closed = false; this.note = "";
    this.draft = InputState.new({placeholder:"Message the selected agent"});
    cx.timer.every(900, ctx => { if (this.conn && !this.pending) this.act({op:"state"},ctx); });
    this.act({op:"state"},cx);
  }
  close() {
    this.closed = true;
    this.conn?.close();
    this.conn = null;
    this.state = null;
    this.draft.set_value("");
  }
  act(req,cx) {
    if (this.pending || this.closed) return;
    this.pending = true;
    const old = identity(this.state);
    const typed = this.draft.value();
    const connection = this.conn;
    cx.spawn(async ctx => {
      try {
        const bridge = connection ?? await openBridge();
        if (this.closed) { bridge.close(); return; }
        this.conn = bridge;
        const reply = await this.conn.request(req);
        if (this.closed) return;
        if (!reply.state || typeof reply.state.revision !== "number") throw Error("invalid state");
        if (old !== identity(reply.state) || (req.op==="send" && reply.accepted && this.draft.value()===typed)) this.draft.set_value("");
        this.state = reply.state; this.note = "";
      } catch {
        this.conn?.close(); this.conn = null; this.state = null; this.draft.set_value("");
        this.note = "The local companion is unavailable. Reconnect or check the Remote Control installation.";
      } finally { this.pending = false; if (!this.closed) ctx.notify(); }
    });
  }
  pair(cx) {
    const link = cx.read_from_clipboard()?.trim();
    if (!link || !/^https:\/\/vandermode\.github\.io\/herdr-mobile-relay\/#pair=[A-Za-z0-9_-]+$/.test(link) || link.length>2200) {
      this.note = "Copy a pairing link from the host, then choose Pair from Clipboard."; cx.notify(); return;
    }
    this.draft.set_value("");
    this.act({op:"pair",link},cx);
  }
  render() {
    const t=theme(), s=this.state;
    const page=v_flex().id("remote-control-view").size_full().min_h(0).p(16).gap(9).bg(t.background).text_color(t.foreground);
    const label=x=>div().text_size(12).text_color(t.dim).child(clean(x));
    const title=x=>div().text_size(17).child(clean(x));
    page.child(h_flex().gap(12).items_center().child(title("Remote Control")).child(label(s?.status ?? "This device")));
    if (!s?.online) {
      page.child(label("Connect to an existing pairing or copy an invitation from the host."));
      page.child(h_flex().gap(8).child(button(t,"native-connect","Connect",cx=>this.act({op:"reconnect"},cx)))
        .child(button(t,"native-pair","Pair from Clipboard",cx=>this.pair(cx))));
    } else if (!s.target) {
      page.child(label("Shared workspace  " + (s.workspaceName || s.workspace || "Loading…")));
      const list=v_flex().id("native-sessions").flex_1().min_h(0).overflow_y_scroll().gap(5);
      if (!s.sessions.length) list.child(label("Waiting for shareable sessions on the host."));
      for (const item of s.sessions) {
        const details=[providers[item.app] || item.app,item.account,item.status].filter(Boolean).join(" · ");
        list.child(button(t,"native-session-"+item.terminal,clean(item.name || item.terminal)+"   "+clean(details),
          cx=>this.act({op:"open",revision:s.revision,terminal:item.terminal,generation:item.generation},cx)));
      }
      page.child(list);
    } else {
      const target=addr(s), row=s.sessions.find(r=>r.terminal===target.terminal && r.generation===target.generation);
      page.child(h_flex().gap(10).items_center().child(button(t,"native-back","All sessions",cx=>this.act({op:"back",...target},cx)))
        .child(title(row?.name || row?.terminal || "Session")).child(label(row?.account || "")));
      page.child(v_flex().id("native-output").flex_1().min_h(0).overflow_y_scroll().bg(t.surface).p(9)
        .child(div().text_size(13).child(clean(s.screen?.text || "Waiting for output…"))));
      const a=s.screen?.approval;
      if (a) {
        page.child(label("Approval request")).child(div().text_size(13).child(clean(a.summary)));
        const choices=h_flex().gap(7);
        for (const [decision,name] of [["allow-once","Allow once"],["deny","Deny"]])
          choices.child(button(t,"native-"+decision,name,cx=>this.act({op:"approve",...target,approvalId:a.id,decision},cx)));
        page.child(choices);
      }
      if (s.screen?.desktopRequired) page.child(label("Handle this request on the host."));
      if (s.screen?.canSend) page.child(h_flex().gap(7).items_center()
        .child(div().flex_1().min_w(0).child(Input.new(this.draft).text_size(13).text_color(t.foreground)))
        .child(button(t,"native-send","Send",cx=>this.act({op:"send",...target,text:this.draft.value()},cx))));
      if (s.screen?.canInterrupt) page.child(button(t,"native-interrupt","Interrupt response",cx=>this.act({op:"interrupt",...target},cx)));
    }
    if (this.note || s?.notice) page.child(label(this.note || s.notice));
    return page;
  }
}
