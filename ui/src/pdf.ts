import type { App } from "@modelcontextprotocol/ext-apps";
import { errorMessage, resultError, type RpcScheduler } from "./api";
import type { PdfInfoResult, RemoteTools } from "./types";

type PdfTool = "rf_pdf_info" | "rf_pdf_page";

export function createPdfApi(app: Pick<App, "callServerTool">, scheduler: RpcScheduler) {
  return {
    async call<K extends PdfTool>(
      name: K,
      args: RemoteTools[K][0],
      priority: "interactive" | "transfer",
      signal: AbortSignal,
    ): Promise<RemoteTools[K][1]> {
      // Use the shared budget and also cancel read-only renders at the MCP transport.
      const result = await scheduler.run(priority, () => {
        signal.throwIfAborted();
        return app.callServerTool({ name, arguments: { ...args } }, { signal });
      }, signal);
      if (result.isError) throw new Error(resultError(result));
      if (!result.structuredContent) throw new Error("远程工具未返回结构化结果。");
      return result.structuredContent as unknown as RemoteTools[K][1];
    },
  };
}

interface PageSlot {
  page: number;
  element: HTMLDivElement;
  request?: AbortController;
  displayedWidth?: number;
}

interface CachedPage {
  width: number;
  dataUrl: string;
}

const maxPages = 24;
const widthStep = 160;
const pageGutter = 12;

export class PdfViewer {
  private readonly life = new AbortController();
  private readonly near = new Set<PageSlot>();
  private readonly visible = new Map<number, number>();
  private readonly cache = new Map<number, CachedPage>();
  private readonly slots: PageSlot[] = [];
  private readonly reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  private readonly toolbar = document.createElement("div");
  private readonly scroll = document.createElement("div");
  private readonly pages = document.createElement("div");
  private readonly pageInput: HTMLInputElement;
  private readonly previous: HTMLButtonElement;
  private readonly next: HTMLButtonElement;
  private readonly zoomOut: HTMLButtonElement;
  private readonly zoomIn: HTMLButtonElement;
  private readonly zoomLabel: HTMLElement;
  private readonly expand: HTMLButtonElement;
  private nearObserver?: IntersectionObserver;
  private pageObserver?: IntersectionObserver;
  private resizeObserver?: ResizeObserver;
  private renderTimer?: number;
  private currentPage = 1;
  private editingPage = false;
  private jumping = false;
  private zoom = 100;
  private renderWidth = 480;

  constructor(
    private readonly api: ReturnType<typeof createPdfApi>,
    readonly path: string,
    private readonly body: HTMLElement,
    private readonly drawer: HTMLElement,
    private readonly standalone = false,
  ) {
    this.toolbar.className = "pdf-toolbar";
    this.toolbar.innerHTML = `
      <form class="pdf-controls" aria-label="PDF 页码" novalidate>
        <button type="button" class="icon-button" data-pdf="previous" aria-label="上一页" title="上一页">‹</button>
        <input type="number" min="1" value="1" inputmode="numeric" aria-label="跳转到页码">
        <span data-pdf="total"></span>
        <button type="button" class="icon-button" data-pdf="next" aria-label="下一页" title="下一页">›</button>
      </form>
      <div class="pdf-controls" role="group" aria-label="PDF 缩放">
        <button type="button" class="icon-button" data-pdf="zoom-out" aria-label="缩小" title="缩小">−</button>
        <span class="pdf-zoom-label" data-pdf="zoom-label">100%</span>
        <button type="button" class="icon-button" data-pdf="zoom-in" aria-label="放大" title="放大">+</button>
        <button type="button" class="button" data-pdf="fit">适应宽度</button>
      </div>
      <button type="button" class="button" data-pdf="expand" aria-pressed="true">分屏预览</button>`;

    const form = this.toolbar.querySelector("form")!;
    this.pageInput = form.querySelector("input")!;
    this.previous = this.control("previous");
    this.next = this.control("next");
    this.zoomOut = this.control("zoom-out");
    this.zoomIn = this.control("zoom-in");
    this.zoomLabel = this.toolbar.querySelector('[data-pdf="zoom-label"]')!;
    this.expand = this.control("expand");
    this.scroll.className = "pdf-scroll";
    this.scroll.tabIndex = 0;
    this.scroll.setAttribute("aria-label", "PDF 页面");
    this.pages.className = "pdf-pages";
    this.pages.style.setProperty("--pdf-gutter", `${pageGutter}px`);
    this.scroll.append(this.pages);

    const options = { signal: this.life.signal };
    form.addEventListener("submit", event => {
      event.preventDefault();
      this.commitPage();
    }, options);
    this.pageInput.addEventListener("input", () => { this.editingPage = true; }, options);
    this.pageInput.addEventListener("blur", () => this.commitPage(), options);
    this.previous.addEventListener("click", () => this.goToPage(this.currentPage - 1), options);
    this.next.addEventListener("click", () => this.goToPage(this.currentPage + 1), options);
    this.zoomOut.addEventListener("click", () => this.zoomTo(this.zoom - 25), options);
    this.zoomIn.addEventListener("click", () => this.zoomTo(this.zoom + 25), options);
    this.control("fit").addEventListener("click", () => this.zoomTo(100), options);
    this.expand.hidden = this.standalone;
    this.expand.addEventListener("click", () => {
      const fullscreen = this.drawer.classList.toggle("preview-fullscreen");
      this.expand.textContent = fullscreen ? "分屏预览" : "全屏阅读";
      this.expand.setAttribute("aria-pressed", String(fullscreen));
    }, options);
    this.scroll.addEventListener("scrollend", () => { this.jumping = false; }, options);
    this.scroll.addEventListener("wheel", () => { this.jumping = false; }, { ...options, passive: true });
    this.scroll.addEventListener("pointerdown", () => { this.jumping = false; }, options);
    this.scroll.addEventListener("keydown", () => { this.jumping = false; }, options);

    const loading = document.createElement("p");
    loading.className = "drawer-message";
    loading.setAttribute("role", "status");
    loading.textContent = "正在加载 PDF…";
    this.body.classList.add("pdf-body");
    this.body.replaceChildren(loading);
    void this.loadDocument();
  }

  dispose(): void {
    this.life.abort();
    this.nearObserver?.disconnect();
    this.pageObserver?.disconnect();
    this.resizeObserver?.disconnect();
    window.clearTimeout(this.renderTimer);
    for (const slot of this.near) slot.request?.abort();
    this.near.clear();
    this.visible.clear();
    this.cache.clear();
    this.slots.length = 0;
    this.pages.replaceChildren();
    this.body.replaceChildren();
    this.body.classList.remove("pdf-body");
    this.drawer.classList.remove("preview-expanded", "preview-fullscreen");
  }

  private control(name: string): HTMLButtonElement {
    return this.toolbar.querySelector<HTMLButtonElement>(`[data-pdf="${name}"]`)!;
  }

  private async loadDocument(): Promise<void> {
    try {
      const info = await this.api.call("rf_pdf_info", { path: this.path }, "interactive", this.life.signal);
      if (!this.life.signal.aborted) this.mountPages(info);
    } catch (error) {
      if (this.life.signal.aborted) return;
      const message = document.createElement("p");
      message.className = "drawer-message error";
      message.setAttribute("role", "alert");
      message.textContent = `无法预览 PDF。${errorMessage(error)}`;
      const download = document.createElement("button");
      download.type = "button";
      download.className = "button pdf-fallback";
      download.dataset.action = "download-preview";
      download.textContent = "下载 PDF";
      this.body.replaceChildren(message, download);
    }
  }

  private mountPages(info: PdfInfoResult): void {
    if (!Number.isInteger(info.page_count) || info.page_count < 1 || !Array.isArray(info.pages) ||
      info.pages.length !== info.page_count || info.pages.some(metric =>
        !Number.isFinite(metric?.width) || metric.width <= 0 || !Number.isFinite(metric.height) || metric.height <= 0)) {
      throw new Error("远程工具返回的 PDF 页尺寸无效。");
    }

    const fragment = document.createDocumentFragment();
    for (const [index, metric] of info.pages.entries()) {
      const page = index + 1;
      const element = document.createElement("div");
      element.className = "pdf-page-slot";
      element.dataset.page = String(page);
      element.style.aspectRatio = `${metric.width} / ${metric.height}`;
      fragment.append(element);
      this.slots.push({ page, element });
    }
    this.pages.append(fragment);
    this.pageInput.max = String(info.page_count);
    this.pageInput.style.width = `${Math.max(3, String(info.page_count).length + 2)}ch`;
    this.toolbar.querySelector('[data-pdf="total"]')!.textContent = `/ ${info.page_count}`;
    this.setCurrentPage(1);
    this.body.replaceChildren(this.toolbar, this.scroll);
    this.renderWidth = this.targetWidth();
    this.observePages();
  }

  private observePages(): void {
    this.nearObserver = new IntersectionObserver(entries => {
      if (this.life.signal.aborted) return;
      const added: PageSlot[] = [];
      for (const entry of entries) {
        const slot = this.slots[Number((entry.target as HTMLElement).dataset.page) - 1];
        if (entry.isIntersecting) {
          this.near.add(slot);
          added.push(slot);
        } else if (this.near.delete(slot)) {
          this.cancelPage(slot);
          slot.element.replaceChildren();
          slot.displayedWidth = undefined;
        }
      }
      for (const slot of added) if (this.near.has(slot)) void this.loadPage(slot);
    }, { root: this.scroll, rootMargin: "550px 0px" });

    this.pageObserver = new IntersectionObserver(entries => {
      if (this.life.signal.aborted) return;
      for (const entry of entries) {
        const page = Number((entry.target as HTMLElement).dataset.page);
        if (entry.isIntersecting && entry.intersectionRect.height > 0) {
          this.visible.set(page, entry.intersectionRect.height);
        } else {
          this.visible.delete(page);
        }
      }
      if (this.jumping || !this.visible.size) return;
      let current = this.currentPage;
      let height = 0;
      for (const [page, visibleHeight] of this.visible) {
        if (visibleHeight > height || (visibleHeight === height && page < current)) {
          current = page;
          height = visibleHeight;
        }
      }
      if (current !== this.currentPage) this.setCurrentPage(current);
    }, { root: this.scroll, threshold: [0, .01, .05, .1, .2, .3, .4, .5, .6, .7, .8, .9, 1] });

    for (const slot of this.slots) {
      this.nearObserver.observe(slot.element);
      this.pageObserver.observe(slot.element);
    }
    this.resizeObserver = new ResizeObserver(() => this.scheduleRenderWidth());
    this.resizeObserver.observe(this.scroll);
  }

  private cancelPage(slot: PageSlot): void {
    slot.request?.abort();
    slot.request = undefined;
  }

  private async loadPage(slot: PageSlot): Promise<void> {
    const width = this.renderWidth;
    if (slot.request || slot.displayedWidth === width) return;
    const request = new AbortController();
    slot.request = request;
    try {
      const cached = this.cache.get(slot.page);
      let dataUrl: string;
      if (cached?.width === width) {
        dataUrl = cached.dataUrl;
      } else {
        const result = await this.api.call("rf_pdf_page", { path: this.path, page: slot.page, width }, "transfer", request.signal);
        request.signal.throwIfAborted();
        if (result.page !== slot.page || !/^data:image\/(?:png|jpeg|webp);base64,/i.test(result.data_url)) {
          throw new Error("远程工具返回的 PDF 页面图像无效。");
        }
        dataUrl = result.data_url;
      }

      const image = document.createElement("img");
      image.alt = `第 ${slot.page} 页`;
      image.decoding = "async";
      image.draggable = false;
      request.signal.addEventListener("abort", () => image.removeAttribute("src"), { once: true });
      image.src = dataUrl;
      await image.decode();
      if (request.signal.aborted) return;
      this.rememberPage(slot.page, { width, dataUrl });
      slot.element.replaceChildren(image);
      slot.displayedWidth = width;
    } catch (error) {
      if (request.signal.aborted || slot.displayedWidth !== undefined) return;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "button pdf-page-retry";
      retry.textContent = `重试第 ${slot.page} 页`;
      retry.title = errorMessage(error);
      retry.addEventListener("click", () => void this.loadPage(slot), { once: true });
      slot.element.replaceChildren(retry);
    } finally {
      if (slot.request === request) slot.request = undefined;
    }
  }

  private rememberPage(page: number, data: CachedPage): void {
    this.cache.delete(page);
    this.cache.set(page, data);
    if (this.cache.size > maxPages) this.cache.delete(this.cache.keys().next().value!);
  }

  private targetWidth(): number {
    const width = (this.scroll.clientWidth - 2 * pageGutter) * (this.zoom / 100) * Math.min(window.devicePixelRatio || 1, 2);
    return Math.max(480, Math.min(1800, Math.round(width / widthStep) * widthStep));
  }

  private scheduleRenderWidth(): void {
    window.clearTimeout(this.renderTimer);
    const width = this.targetWidth();
    if (width === this.renderWidth) return;
    this.renderTimer = window.setTimeout(() => {
      this.renderWidth = width;
      for (const slot of this.near) this.cancelPage(slot);
      for (const slot of this.near) void this.loadPage(slot);
    }, 180);
  }

  private setCurrentPage(page: number): void {
    this.currentPage = page;
    if (!this.editingPage) this.pageInput.value = String(page);
    this.previous.disabled = page === 1;
    this.next.disabled = page === this.slots.length;
  }

  private commitPage(): void {
    if (!this.editingPage) return;
    const page = this.pageInput.valueAsNumber;
    this.editingPage = false;
    this.goToPage(Number.isFinite(page) ? Math.trunc(page) : this.currentPage);
  }

  private goToPage(page: number): void {
    const target = Math.max(1, Math.min(this.slots.length, page));
    const slot = this.slots[target - 1].element;
    const top = Math.min(slot.offsetTop, this.scroll.scrollHeight - this.scroll.clientHeight);
    this.setCurrentPage(target);
    this.jumping = !this.reducedMotion.matches && Math.abs(this.scroll.scrollTop - top) > 1;
    this.scroll.scrollTo({ top, behavior: this.jumping ? "smooth" : "instant" });
  }

  private zoomTo(zoom: number): void {
    if (zoom === this.zoom) return;
    const anchor = this.slots[this.currentPage - 1].element;
    const offset = this.scroll.scrollTop - anchor.offsetTop;
    const progress = offset / (anchor.offsetHeight || 1);
    this.zoom = zoom;
    this.pages.style.setProperty("--pdf-scale", String(zoom / 100));
    this.zoomLabel.textContent = `${zoom}%`;
    this.zoomOut.disabled = zoom === 50;
    this.zoomIn.disabled = zoom === 200;
    this.jumping = false;
    this.scroll.scrollTop = anchor.offsetTop + (offset < 0 ? offset : progress * anchor.offsetHeight);
    this.scheduleRenderWidth();
  }
}
