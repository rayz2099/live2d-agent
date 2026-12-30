import { useId } from "react";

interface BrandIconProps {
  size?: number;
  className?: string;
}

/** 卡通白鹡鸰（White Wagtail）品牌图标组件（使用独立渐变 ID 避免多实例 SVG 冲突）。 */
export function BrandIcon({ size = 22, className = "" }: BrandIconProps) {
  const uid = useId().replace(/:/g, "");
  const clipId = `${uid}-clip`;
  const bodyClipId = `${uid}-body`;
  const bgId = `${uid}-bg`;
  const haloId = `${uid}-halo`;
  const whiteId = `${uid}-white`;
  const blackId = `${uid}-black`;
  const greyId = `${uid}-grey`;
  const arcId = `${uid}-arc`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 64 64"
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
    >
      <defs>
        <clipPath id={clipId}>
          <rect x="0" y="0" width="64" height="64" rx="15" ry="15" />
        </clipPath>
        <clipPath id={bodyClipId}>
          <path d="M 13.5 22.2 C 13.5 16.0 18.2 12.4 23.6 12.9 C 28.3 13.4 31.6 17.1 31.6 22.4 C 31.6 24.1 32.6 25.5 34.8 27.1 C 39.2 30.2 42.0 34.0 41.0 38.8 C 39.8 44.4 33.4 48.1 25.9 47.6 C 18.2 47.1 13.8 42.0 14.6 34.8 C 15.1 31.1 15.7 29.2 14.8 26.9 C 14.0 25.2 13.5 23.8 13.5 22.2 Z" />
        </clipPath>
        <linearGradient id={bgId} x1="14%" y1="6%" x2="86%" y2="94%">
          <stop offset="0%" stopColor="#3B82C4" />
          <stop offset="48%" stopColor="#224C8E" />
          <stop offset="100%" stopColor="#132554" />
        </linearGradient>
        <radialGradient id={haloId} cx="46%" cy="44%" r="56%">
          <stop offset="0%" stopColor="#BAE6FD" stopOpacity="0.48" />
          <stop offset="52%" stopColor="#60A5FA" stopOpacity="0.20" />
          <stop offset="100%" stopColor="#1E3A8A" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={whiteId} x1="25%" y1="12%" x2="72%" y2="92%">
          <stop offset="0%" stopColor="#FFFFFF" />
          <stop offset="70%" stopColor="#F5F9FF" />
          <stop offset="100%" stopColor="#D6E4F5" />
        </linearGradient>
        <linearGradient id={blackId} x1="20%" y1="10%" x2="80%" y2="92%">
          <stop offset="0%" stopColor="#2B374E" />
          <stop offset="45%" stopColor="#192233" />
          <stop offset="100%" stopColor="#0F1521" />
        </linearGradient>
        <linearGradient id={greyId} x1="18%" y1="10%" x2="82%" y2="90%">
          <stop offset="0%" stopColor="#D3DFEC" />
          <stop offset="58%" stopColor="#AEC1D6" />
          <stop offset="100%" stopColor="#879DB8" />
        </linearGradient>
        <linearGradient id={arcId} x1="0%" y1="100%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#7DD3FC" stopOpacity="0.20" />
          <stop offset="45%" stopColor="#E0F2FE" stopOpacity="0.88" />
          <stop offset="100%" stopColor="#7DD3FC" stopOpacity="0.28" />
        </linearGradient>
      </defs>

      <g clipPath={`url(#${clipId})`}>
        <rect width="64" height="64" fill={`url(#${bgId})`} />
        <rect width="64" height="64" fill={`url(#${haloId})`} />

        <path
          d="M 10 50 C 21 55 37 54 49 45 C 53 42 56 38 58 34"
          fill="none"
          stroke={`url(#${arcId})`}
          strokeWidth="1.4"
          strokeLinecap="round"
        />

        <g stroke="#182234" strokeWidth="1.5" strokeLinecap="round" fill="none">
          <path d="M 26 45 L 24.5 51.2 M 22.5 51.5 L 26.2 51.6" />
          <path d="M 30.8 44.6 L 30.2 51.0 M 28.2 51.4 L 32.0 51.5" />
        </g>

        <path
          d="M 38.2 40.2 L 56.2 22.4 C 57.2 21.4 57.6 20.0 56.6 19.2 C 55.6 18.4 54.2 19.2 52.8 20.6 L 36.8 36.2 Z"
          fill={`url(#${whiteId})`}
        />
        <path
          d="M 35.8 37.2 L 56.4 15.8 C 57.8 14.4 59.2 14.6 59.5 15.8 C 59.8 16.9 58.8 18.3 57.4 19.7 L 38.4 39.4 Z"
          fill={`url(#${blackId})`}
        />

        <g clipPath={`url(#${bodyClipId})`}>
          <rect x="11" y="10" width="34" height="40" fill={`url(#${whiteId})`} />
          <path
            d="M 29.5 24.0 C 32.6 24.6 37.2 27.0 41.4 31.2 C 43.2 33.0 43.4 35.8 41.8 38.3 C 37.7 37.7 32.4 34.4 28.3 29.9 C 27.5 27.7 28.1 25.2 29.5 24.0 Z"
            fill={`url(#${greyId})`}
          />
          <path
            d="M 17.5 13.0 C 20.6 11.4 25.6 11.4 29.4 13.8 C 33.0 16.1 33.6 20.6 32.8 25.5 C 31.1 26.6 29.4 26.9 27.8 26.1 C 27.2 22.7 25.9 19.9 23.6 17.9 C 21.6 16.2 19.2 14.6 17.5 13.0 Z"
            fill={`url(#${blackId})`}
          />
          <path
            d="M 13.9 28.5 C 17.2 28.3 20.8 28.6 23.5 29.8 C 25.7 30.9 26.4 33.6 25.6 36.2 C 24.7 39.2 21.6 40.6 18.5 39.6 C 15.3 38.7 13.6 35.7 13.7 32.2 Z"
            fill={`url(#${blackId})`}
          />
        </g>

        <path
          d="M 26.4 29.2 C 31.6 28.6 38.0 30.6 43.6 35.5 C 45.8 37.4 46.6 38.9 45.5 39.9 C 44.1 41.0 40.6 40.5 36.6 39.4 C 31.1 37.8 26.9 35.5 25.6 32.4 C 25.1 31.0 25.4 29.6 26.4 29.2 Z"
          fill={`url(#${blackId})`}
        />
        <path
          d="M 31.2 35.3 C 35.8 36.7 40.3 38.1 44.5 38.7"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="1.35"
          strokeLinecap="round"
        />
        <path
          d="M 26.2 29.1 C 29.7 28.0 34.5 29.2 38.1 32.2 C 38.9 32.8 38.7 33.9 37.5 34.2 C 34.0 35.0 29.5 34.2 26.5 32.2 C 25.4 31.4 25.3 29.6 26.2 29.1 Z"
          fill={`url(#${greyId})`}
        />
        <path
          d="M 27.4 32.4 C 30.5 33.8 34.4 34.2 37.5 33.8"
          fill="none"
          stroke="#FFFFFF"
          strokeWidth="1.2"
          strokeLinecap="round"
        />

        <path d="M 14.0 21.4 L 7.8 23.2 L 14.0 25.0 C 14.5 23.9 14.5 22.4 14.0 21.4 Z" fill="#263246" />

        <ellipse cx="16.7" cy="25.6" rx="1.9" ry="1.0" fill="#FF8FB1" fillOpacity="0.38" />
        <circle cx="18.8" cy="21.7" r="2.6" fill="#0F172A" />
        <circle cx="17.9" cy="20.8" r="0.95" fill="#FFFFFF" />
        <circle cx="19.6" cy="22.5" r="0.45" fill="#FFFFFF" />

        <path
          d="M 54.0 8.8 C 54.3 10.6 55.0 11.3 56.8 11.6 C 55.0 11.9 54.3 12.6 54.0 14.4 C 53.7 12.6 53.0 11.9 51.2 11.6 C 53.0 11.3 53.7 10.6 54.0 8.8 Z"
          fill="#E0F2FE"
        />
        <circle cx="10.8" cy="12.2" r="1.15" fill="#BAE6FD" fillOpacity="0.9" />
      </g>
      <rect
        x="0.75"
        y="0.75"
        width="62.5"
        height="62.5"
        rx="14.25"
        ry="14.25"
        fill="none"
        stroke="#FFFFFF"
        strokeOpacity="0.24"
        strokeWidth="1.5"
      />
    </svg>
  );
}
