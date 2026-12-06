import type { SVGProps } from "react";

const INK = "#232323";
const CREAM = "#F4F1EB";

/** Four-point sparkle centred on (cx, cy). */
const sparkle = (cx: number, cy: number, r: number) =>
  `M${cx} ${cy - r}Q${cx} ${cy} ${cx + r} ${cy}Q${cx} ${cy} ${cx} ${cy + r}Q${cx} ${cy} ${cx - r} ${cy}Q${cx} ${cy} ${cx} ${cy - r}Z`;

const hexagon = (cx: number, cy: number, r: number) =>
  Array.from({ length: 6 }, (_, i) => {
    const a = (Math.PI / 3) * i - Math.PI / 2;
    return `${i === 0 ? "M" : "L"}${(cx + r * Math.cos(a)).toFixed(1)} ${(cy + r * Math.sin(a)).toFixed(1)}`;
  }).join("") + "Z";

const stroke = { stroke: INK, strokeWidth: 13, strokeLinecap: "round", fill: "none" } as const;

/** The agent: a terminal with a face, holding a coin. */
export function HeroArtLeft({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 460 540" aria-hidden="true" className={className}>
      <circle cx="236" cy="262" r="136" fill={CREAM} />
      <circle cx="84" cy="440" r="62" fill={CREAM} />
      <circle cx="398" cy="88" r="40" fill={CREAM} />
      <path d={sparkle(300, 58, 15)} fill="#FFBF2F" />
      <path d={sparkle(58, 236, 10)} fill="#FFBF2F" />
      <path d={sparkle(352, 474, 13)} fill="#FFBF2F" />
      <path d={sparkle(424, 262, 8)} fill="#3784F4" />
      <circle cx="40" cy="304" r="13" fill="#16A865" />
      <circle cx="426" cy="338" r="10" fill="#3784F4" />
      <circle cx="232" cy="486" r="17" fill="#F2482A" />
      <circle cx="152" cy="72" r="6" fill="#FFBF2F" />
      <path d="M250 66q18-16 40-8" {...stroke} stroke="#16A865" strokeWidth="9" />
      <g className="bob-late">
        <path d="M70 92L96 134L70 149L44 134Z" fill="#8DBBFF" />
        <path d="M70 155L96 140L70 178L44 140Z" fill="#3784F4" />
      </g>
      <g className="bob">
        <path d="M196 338L188 398" {...stroke} />
        <path d="M268 338L276 398" {...stroke} />
        <rect x="164" y="390" width="42" height="21" rx="10.5" fill="#D97757" />
        <rect x="260" y="390" width="42" height="21" rx="10.5" fill="#D97757" />
        <path d="M128 262C102 270 86 288 74 312" {...stroke} />
        <path d="M336 246C362 232 376 214 386 192" {...stroke} />
        <rect x="120" y="148" width="224" height="196" rx="46" fill={INK} />
        <circle cx="160" cy="180" r="7" fill="#F2482A" />
        <circle cx="182" cy="180" r="7" fill="#FFBF2F" />
        <circle cx="204" cy="180" r="7" fill="#16A865" />
        <ellipse cx="198" cy="250" rx="17" ry="23" fill="#fff" />
        <ellipse cx="266" cy="250" rx="17" ry="23" fill="#fff" />
        <circle cx="203" cy="244" r="8" fill={INK} />
        <circle cx="271" cy="244" r="8" fill={INK} />
        <circle cx="162" cy="292" r="10" fill="#D97757" />
        <circle cx="302" cy="292" r="10" fill="#D97757" />
        <path d="M214 296Q232 312 250 296" {...stroke} stroke="#fff" strokeWidth="7" />
        <circle cx="398" cy="166" r="34" fill="#FFBF2F" />
        <circle cx="398" cy="166" r="23" fill="none" stroke="#F29A0E" strokeWidth="5" />
        <path d="M382 148L375 158" {...stroke} stroke="#fff" strokeWidth="5" opacity="0.7" />
      </g>
    </svg>
  );
}

/** The guardrails: a happy shield, a post-quantum hexagon, a refusal and a time lock. */
export function HeroArtRight({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 460 540" aria-hidden="true" className={className}>
      <circle cx="226" cy="268" r="136" fill={CREAM} />
      <circle cx="392" cy="452" r="56" fill={CREAM} />
      <circle cx="84" cy="100" r="46" fill={CREAM} />
      <path d={sparkle(318, 66, 14)} fill="#FFBF2F" />
      <path d={sparkle(40, 252, 9)} fill="#3784F4" />
      <path d={sparkle(160, 482, 12)} fill="#FFBF2F" />
      <path d={sparkle(432, 300, 9)} fill="#FFBF2F" />
      <circle cx="420" cy="216" r="11" fill="#3784F4" />
      <circle cx="302" cy="500" r="8" fill="#16A865" />
      <circle cx="168" cy="58" r="7" fill="#F2482A" />
      <path d="M22 336l26-18v11h24v14H48v11z" fill="#3784F4" />
      <g className="bob-late">
        <path d={hexagon(96, 120, 42)} fill="#8B5CF6" stroke="#8B5CF6" strokeWidth="10" strokeLinejoin="round" />
        <circle cx="83" cy="114" r="6" fill="#fff" />
        <circle cx="109" cy="114" r="6" fill="#fff" />
        <path d="M86 132Q96 140 106 132" {...stroke} stroke="#fff" strokeWidth="5" />
      </g>
      <g className="bob">
        <path d="M206 362L198 420" {...stroke} />
        <path d="M254 362L262 420" {...stroke} />
        <ellipse cx="192" cy="424" rx="21" ry="10.5" fill="#3784F4" />
        <ellipse cx="268" cy="424" rx="21" ry="10.5" fill="#3784F4" />
        <path d="M140 236C114 244 100 262 94 284" {...stroke} />
        <path d="M318 230C346 216 360 196 368 176" {...stroke} />
        <path d="M229 146C262 162 296 168 330 164C336 262 300 334 229 372C158 334 122 262 128 164C162 168 196 162 229 146Z" fill="#16A865" />
        <path d="M190 246q13-13 26 0M242 246q13-13 26 0" {...stroke} strokeWidth="7" />
        <path d="M212 278q17 15 34 0" {...stroke} strokeWidth="7" />
        <circle cx="182" cy="272" r="9" fill="#FF9C80" />
        <circle cx="276" cy="272" r="9" fill="#FF9C80" />
        <circle cx="378" cy="152" r="30" fill="#fff" stroke="#ECEAE5" strokeWidth="3" />
        <path d="M364 152l9 9 17-18" {...stroke} stroke="#16A865" strokeWidth="7" strokeLinejoin="round" />
      </g>
      <g className="bob-late">
        <circle cx="84" cy="420" r="32" fill="#F2482A" />
        <path d="M72 408L96 432M96 408L72 432" {...stroke} stroke="#fff" strokeWidth="7" />
      </g>
      <g className="bob">
        <path d="M374 401H410L392 437Z" fill="#FFBF2F" />
        <path d="M374 473H410L392 437Z" fill="#FFD978" />
        <rect x="368" y="392" width="48" height="10" rx="5" fill={INK} />
        <rect x="368" y="472" width="48" height="10" rx="5" fill={INK} />
      </g>
    </svg>
  );
}

/** The agent's face as the mark. */
export function Logo({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 28 28" aria-hidden="true" className={className}>
      <rect x="1" y="1" width="26" height="26" rx="8" fill={INK} />
      <ellipse cx="10.4" cy="13.5" rx="3.3" ry="4.4" fill="#fff" />
      <ellipse cx="17.6" cy="13.5" rx="3.3" ry="4.4" fill="#fff" />
      <circle cx="11.3" cy="12.4" r="1.6" fill={INK} />
      <circle cx="18.5" cy="12.4" r="1.6" fill={INK} />
    </svg>
  );
}

type IconProps = SVGProps<SVGSVGElement>;

function Icon({ children, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export const CheckIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5 12.5l4.5 4.5L19 7.5" />
  </Icon>
);
export const CrossIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />
  </Icon>
);
export const SwapIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M7 4L3.5 7.5 7 11M3.5 7.5H17M17 13l3.5 3.5L17 20M20.5 16.5H7" />
  </Icon>
);
export const ClockIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="12" cy="12" r="8.5" />
    <path d="M12 7.5V12l3 2" />
  </Icon>
);
export const EyeIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" />
    <circle cx="12" cy="12" r="2.8" />
  </Icon>
);
export const SearchIcon = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="11" cy="11" r="6.5" />
    <path d="M16 16l4.5 4.5" />
  </Icon>
);
export const TerminalIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5 7l5 5-5 5M12.5 17H19" />
  </Icon>
);
export const ArrowUpRightIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M7.5 16.5l9-9M9 7.5h7.5V15" />
  </Icon>
);
export const ArrowRightIcon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4.5 12h15M14 6.5l5.5 5.5-5.5 5.5" />
  </Icon>
);
