import { describe, expect, it } from "vitest";
import { descriptionToHtml } from "@/lib/description";

describe("descriptionToHtml", () => {
  it("splits paragraphs on blank lines and keeps single line breaks", () => {
    expect(descriptionToHtml("Vintage denim jacket.\nSize M.\n\nShips fast.")).toBe(
      "<p>Vintage denim jacket.<br>Size M.</p><p>Ships fast.</p>",
    );
  });

  it("turns bullet runs into a list between paragraphs", () => {
    expect(
      descriptionToHtml("Features:\n- Button front\n• Two pockets\n* Lined\nSee photos."),
    ).toBe(
      "<p>Features:</p><ul><li>Button front</li><li>Two pockets</li><li>Lined</li></ul><p>See photos.</p>",
    );
  });

  it("escapes markup characters", () => {
    expect(descriptionToHtml('Size <M> & "fits large"')).toBe(
      "<p>Size &lt;M&gt; &amp; &quot;fits large&quot;</p>",
    );
  });

  it("normalizes CRLF and returns empty for blank input", () => {
    expect(descriptionToHtml("a\r\nb")).toBe("<p>a<br>b</p>");
    expect(descriptionToHtml("  \n\n ")).toBe("");
  });
});
