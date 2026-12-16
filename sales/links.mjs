/**
 * A lot's catalogue page at its house, built from the lot's own row in the
 * lots table: the house's sale code (sale_label) and the lot number. For the
 * pedigree references on a horse's page (16 December 2026: "the rule is the
 * link to the sales company pedigree for the closest relation that sold the
 * most recent thing").
 *
 * Only houses whose lot pages are addressed by the code we hold:
 *   - Tattersalls and Tattersalls Ireland: the lot page, secure.tattersalls.com
 *     (.ie)/4DCGI/Entry/Lot/<code>/<lot>, as the HIT pages link a lot (the
 *     page sets its cookie and reloads in a browser);
 *   - Arqana: the lot's pedigree PDF, arqana.com/upload/pedigrees/vente<id>/fra/<lot>.pdf;
 *   - Magic Millions: catalogue.magicmillions.com.au/sale/<code>/lot/<lot>, as
 *     the site's own Magic Millions catalogues link a lot.
 * Any other house gives null: its lot pages need an id the lots table does
 * not keep.
 */
const LOT = /^\d{1,5}[A-Z]?$/i;

export function lotLink(row) {
  const lot = String(row?.lot ?? "").trim();
  const label = String(row?.sale_label ?? "").trim();
  if (!LOT.test(lot) || !label) return null;
  const at = (url, kind, house) => ({ url, kind, house });
  switch (row?.source) {
    case "tattersalls":
      if (/^[A-Z]+\d?\d{2}$/.test(label)) return at(`https://secure.tattersalls.com/4DCGI/Entry/Lot/${label}/${lot}`, "lot page", "Tattersalls");
      return null;
    case "tattersallsireland":
      if (/^[A-Z0-9]{3,8}$/.test(label)) return at(`https://secure.tattersalls.ie/4DCGI/Entry/Lot/${label}/${lot}`, "lot page", "Tattersalls Ireland");
      return null;
    case "arqana": {
      const m = label.match(/^ARQ(\d{1,6})$/);
      return m ? at(`https://www.arqana.com/upload/pedigrees/vente${m[1]}/fra/${lot}.pdf`, "pedigree", "Arqana") : null;
    }
    case "magicmillions":
      if (/^[A-Z0-9]{3,8}$/i.test(label)) return at(`https://catalogue.magicmillions.com.au/sale/${encodeURIComponent(label)}/lot/${encodeURIComponent(lot)}`, "lot page", "Magic Millions");
      return null;
    default:
      return null;
  }
}

export default { lotLink };
