import { JSX } from 'react'
import { IconBaseProps } from 'react-icons'

// PrismClash 三棱镜分光图标（单色 currentColor，适配亮/暗色与悬浮窗前景色）
function MihomoIcon({ size = '1em', ...props }: IconBaseProps): JSX.Element {
  return (
    <svg
      viewBox="0 0 64 64"
      width={size}
      height={size}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      {/* 入射光线 */}
      <line
        x1="2"
        y1="32"
        x2="21.5"
        y2="32"
        stroke="currentColor"
        strokeWidth="2.8"
        strokeLinecap="round"
        opacity="0.9"
      />
      {/* 棱镜外轮廓 */}
      <path
        d="M32 9L52.5 49.5H11.5L32 9Z"
        stroke="currentColor"
        strokeWidth="3.6"
        strokeLinejoin="round"
      />
      {/* 棱镜内折面 */}
      <path
        d="M32 22L42.5 43.5H21.5L32 22Z"
        fill="currentColor"
        opacity="0.22"
      />
      {/* 三束分光折射光线 */}
      <path
        d="M21.5 32L37.5 29L61 18"
        stroke="currentColor"
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M21.5 32L39.5 33.5L62 28.5"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity="0.88"
      />
      <path
        d="M21.5 32L41 38L61 39.5"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity="0.72"
      />
    </svg>
  )
}

export default MihomoIcon
