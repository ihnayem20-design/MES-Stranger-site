import { useEffect, useRef, useState } from 'react';

const AD_WIDTH = 728;
const AD_HEIGHT = 90;

interface SponsoredLeaderboardProps {
  className?: string;
}

/**
 * Responsive 728x90 leaderboard banner loading `/ad-leaderboard.html` inside a
 * strictly sandboxed iframe (no `allow-same-origin` or `allow-top-navigation`).
 * Scales down smoothly via ResizeObserver on phones/tablets so every visitor
 * sees the complete banner with zero horizontal overflow.
 */
export function SponsoredLeaderboard({ className = '' }: SponsoredLeaderboardProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scale, setScale] = useState(1);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const updateScale = () => {
      const available = el.clientWidth;
      if (available <= 0) return;
      setScale(Math.min(1, available / AD_WIDTH));
    };

    updateScale();

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateScale);
      return () => window.removeEventListener('resize', updateScale);
    }

    const observer = new ResizeObserver(updateScale);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const scaledHeight = Math.max(44, Math.round(AD_HEIGHT * scale));

  return (
    <div className={`mx-auto max-w-6xl px-4 sm:px-6 lg:px-8 pt-10 pb-2 ${className}`}>
      <div className="mx-auto max-w-[772px] rounded-2xl border border-[var(--vk-border)]/80 bg-[var(--vk-card)]/85 px-3 py-3 sm:px-5 sm:py-3.5 shadow-sm transition-colors">
        <div className="flex items-center justify-between mb-1.5 px-0.5">
          <span className="inline-flex items-center gap-1.5 text-[10px] font-medium uppercase tracking-[0.14em] text-[var(--vk-muted)]">
            <span
              className="h-1.5 w-1.5 rounded-full bg-[var(--vk-primary)] opacity-80"
              aria-hidden="true"
            />
            Sponsored
          </span>
          <span className="text-[10px] font-mono-num text-[var(--vk-muted)]/70">Ad</span>
        </div>

        <div ref={containerRef} className="w-full flex justify-center">
          <div
            className="relative overflow-hidden rounded-xl border border-[var(--vk-border)]/70 bg-[var(--vk-bg-elevated)]/70 flex items-center justify-center"
            style={{
              width: Math.round(AD_WIDTH * scale),
              height: scaledHeight,
            }}
          >
            {/* Subtle backing visible only if an ad blocker or unapproved preview domain hides the creative */}
            <div
              aria-hidden="true"
              className="pointer-events-none select-none flex items-center justify-center gap-2 px-4 text-center"
            >
              <span className="text-[11px] font-medium tracking-wide text-[var(--vk-muted)]/75">
                Sponsored Banner
              </span>
              <span className="hidden sm:inline text-[10px] text-[var(--vk-muted)]/50">
                · Displays automatically on approved live site
              </span>
            </div>

            <iframe
              title="Sponsored leaderboard advertisement"
              src="/ad-leaderboard.html"
              width={AD_WIDTH}
              height={AD_HEIGHT}
              loading="eager"
              referrerPolicy="strict-origin-when-cross-origin"
              scrolling="no"
              sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms"
              className="absolute top-0 left-0 z-10 border-0 block bg-transparent"
              style={{
                width: AD_WIDTH,
                height: AD_HEIGHT,
                transform: `scale(${scale})`,
                transformOrigin: 'top left',
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
