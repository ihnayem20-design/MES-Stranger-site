interface SponsoredBannerProps {
  /** Compact mode fits smoothly inside the ended-chat card; default fits page sections. */
  variant?: 'card' | 'section';
  className?: string;
}

/**
 * Isolated 300x250 banner slot loading `/ad-banner.html` inside a sandboxed
 * iframe. Using a dedicated static HTML document instead of `about:srcdoc`
 * provides the ad network with a real page URL and origin referrer (needed for
 * live domain fill after publishing) while omitting `allow-same-origin` so the
 * third-party ad script stays isolated from localStorage, cookies, and React.
 */
export function SponsoredBanner({
  variant = 'section',
  className = '',
}: SponsoredBannerProps) {
  const frameContent = (
    <div className="flex flex-col items-center">
      <div className="w-full max-w-[300px] flex items-center justify-between mb-2 px-0.5">
        <span className="inline-flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.14em] text-[var(--vk-muted)]">
          <span
            className="h-1.5 w-1.5 rounded-full bg-[var(--vk-primary)] opacity-80"
            aria-hidden="true"
          />
          Sponsored
        </span>
        <span className="text-[10px] font-mono-num text-[var(--vk-muted)]/70">Ad</span>
      </div>

      <div className="relative w-[300px] h-[250px] max-w-full overflow-hidden rounded-2xl border border-[var(--vk-border)]/80 bg-[var(--vk-bg-elevated)]/75 flex items-center justify-center">
        <div
          aria-hidden="true"
          className="pointer-events-none select-none flex flex-col items-center justify-center text-center px-6 gap-1.5"
        >
          <span className="text-[11px] font-medium tracking-wide text-[var(--vk-muted)]/75">
            Sponsored space
          </span>
          <span className="text-[10px] text-[var(--vk-muted)]/50">
            Displays automatically when approved live domain serves ads
          </span>
        </div>

        <iframe
          title="Sponsored advertisement"
          src="/ad-banner.html"
          width={300}
          height={250}
          loading="eager"
          referrerPolicy="strict-origin-when-cross-origin"
          scrolling="no"
          sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms"
          className="absolute inset-0 z-10 border-0 w-[300px] h-[250px] block bg-transparent"
        />
      </div>
    </div>
  );

  if (variant === 'card') {
    return (
      <div className={`border-t border-[var(--vk-border)] pt-3.5 flex justify-center ${className}`}>
        {frameContent}
      </div>
    );
  }

  return (
    <div className={`mx-auto max-w-6xl px-4 sm:px-6 lg:px-8 pb-14 flex justify-center ${className}`}>
      <div className="rounded-3xl border border-[var(--vk-border)] bg-[var(--vk-card)]/90 p-4 sm:p-5 shadow-lg transition-colors">
        {frameContent}
      </div>
    </div>
  );
}
