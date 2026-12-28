import type { JSXValue } from '@zeus-js/zeus';

// Both applications own their locale signals and their own session forms.
export function LoginBrand(props: {
  name: string;
  eyebrow: string;
  headline: string;
  lead: string;
  footnote: string;
}): JSXValue {
  return (
    <section class="login-brand" data-testid="login-brand">
      <span class="brand">
        <span class="brand-mark" aria-hidden="true"><span /><span /><span /></span>
        <span class="brand-word">{props.name}</span>
      </span>
      <div class="login-copy">
        <p class="eyebrow">{props.eyebrow}</p>
        <h1>{props.headline}</h1>
        <p>{props.lead}</p>
      </div>
      <p class="login-footnote">{props.footnote}</p>
    </section>
  );
}
