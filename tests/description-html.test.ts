import { describe, expect, it } from "vitest";
import { descriptionToHtml, stripCitations, stripCitationsDeep } from "@/lib/description";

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

describe("stripCitations", () => {
  it("removes web-search citations and links from listing text", () => {
    expect(
      stripCitations(
        "Pairs with a DXR-8 parent monitor. ([documents.cdn.ifixit.com](https://documents.cdn.ifixit.com/x.pdf?utm_source=openai#page=1)) It has night vision.",
      ),
    ).toBe("Pairs with a DXR-8 parent monitor. It has night vision.");
    expect(stripCitations("See [the manual](https://a.example/m) online")).toBe(
      "See the manual online",
    );
    expect(stripCitations("Infrared night vision ([infantoptics.com](https://www.infantoptic")).toBe(
      "Infrared night vision",
    );
    expect(stripCitations("Line one.\nLine two.")).toBe("Line one.\nLine two.");
  });

  it("walks nested model output", () => {
    expect(
      stripCitationsDeep({ a: ["x ([s](https://s/))"], b: { value: "y https://s/z" }, n: 3 }),
    ).toEqual({ a: ["x"], b: { value: "y" }, n: 3 });
  });
});
