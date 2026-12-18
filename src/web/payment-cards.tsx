import type { CSSProperties, ReactNode } from "react";
import type { AdminPaymentCard, PaymentCardBrand } from "../shared/api.ts";
import greyBg from "./card-assets/grey-standard-card.webp";
import greyLogo from "./card-assets/grey.svg";
import visaPlatinumLogo from "./card-assets/visa-platinum.svg";
import wiseBg from "./card-assets/wise-digital-blue.png";
import wiseVisaOverlay from "./card-assets/wise-scheme-visa-white.png";
import "./payment-cards.css";

export type CardBrand = PaymentCardBrand;

export interface PaymentCardProps {
  last4?: string;
  compact?: boolean;
  className?: string;
  style?: CSSProperties;
}

const BRAND_LABELS: Record<PaymentCardBrand, string> = {
  grey: "Grey",
  wise: "Wise",
};

export function paymentCardBrandLabel(brand: PaymentCardBrand): string {
  return BRAND_LABELS[brand];
}

export function paymentCardTitle(card: Pick<AdminPaymentCard, "brand" | "label">): string {
  return card.label?.trim() || paymentCardBrandLabel(card.brand);
}

export function paymentCardOptionLabel(card: Pick<AdminPaymentCard, "brand" | "last4" | "label">): string {
  const brand = paymentCardBrandLabel(card.brand);
  const label = card.label?.trim();
  const digits = card.last4 ? `•••• ${card.last4}` : "";
  if (label && digits) return `${label} (${brand} ${digits})`;
  if (label) return `${label} (${brand})`;
  if (digits) return `${brand} · ${digits}`;
  return brand;
}

export function paymentCardChipLabel(card: Pick<AdminPaymentCard, "brand" | "last4" | "label">): string {
  const label = card.label?.trim();
  if (label && card.last4) return `${label} · ${card.last4}`;
  if (label) return label;
  if (card.last4) return `${paymentCardBrandLabel(card.brand)} · ${card.last4}`;
  return paymentCardBrandLabel(card.brand);
}

function CardNumber({ last4 }: { last4: string }) {
  return (
    <div className="pay-card-number">
      <span className="pay-card-dots" aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
      </span>
      <span>{last4}</span>
    </div>
  );
}

function CardFrame({
  classes,
  label,
  compact,
  style,
  children,
}: {
  classes: string;
  label: string;
  compact?: boolean;
  style?: CSSProperties;
  children: ReactNode;
}) {
  if (compact) {
    return (
      <div className={classes} style={style} aria-hidden="true">
        {children}
      </div>
    );
  }
  return (
    <div className={classes} style={style} role="img" aria-label={label}>
      {children}
    </div>
  );
}

export function GreyCard({ last4, compact, className, style }: PaymentCardProps) {
  const label = last4 ? `Grey Visa Platinum card ending in ${last4}` : "Grey Visa Platinum card";
  const classes = ["pay-card", "pay-card-grey", compact && "pay-card-compact", className].filter(Boolean).join(" ");
  return (
    <CardFrame classes={classes} label={label} compact={compact} style={style}>
      <img className="pay-card-layer" src={greyBg} alt="" draggable={false} />
      <div className="pay-card-content">
        <div className="pay-card-head">
          <img className="pay-card-grey-logo" src={greyLogo} alt="" draggable={false} />
          <img className="pay-card-visa-platinum" src={visaPlatinumLogo} alt="" draggable={false} />
        </div>
        {!compact && last4 && <CardNumber last4={last4} />}
      </div>
    </CardFrame>
  );
}

export function WiseCard({ last4, compact, className, style }: PaymentCardProps) {
  const label = last4 ? `Digital Wise Visa card ending in ${last4}` : "Digital Wise Visa card";
  const classes = ["pay-card", "pay-card-wise", compact && "pay-card-compact", className].filter(Boolean).join(" ");
  return (
    <CardFrame classes={classes} label={label} compact={compact} style={style}>
      <img className="pay-card-layer" src={wiseBg} alt="" draggable={false} />
      <img className="pay-card-layer" src={wiseVisaOverlay} alt="" draggable={false} />
      {!compact && last4 && (
        <div className="pay-card-content">
          <CardNumber last4={last4} />
        </div>
      )}
    </CardFrame>
  );
}

export function PaymentCard({ brand, ...props }: PaymentCardProps & { brand: PaymentCardBrand }) {
  return brand === "grey" ? <GreyCard {...props} /> : <WiseCard {...props} />;
}
