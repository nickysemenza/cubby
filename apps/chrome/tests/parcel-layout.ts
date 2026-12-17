export const parcelSummary = (
  value: string,
) => `<section><header><button aria-label="Copy tracking number">#<span>${value}</span></button></header>
  <div><div role="progressbar"></div><div><button onclick="document.querySelector('section').replaceWith(document.querySelector('template').content.cloneNode(true))">View more details</button></div></div></section>`;
export const parcelDetails = (
  id: string,
  title = id,
) => `<nav>Tracking ID: <span>${title}</span><button>Copy</button></nav>
  <div><div><h2>Travel history</h2><table><tbody><tr><td>Tuesday</td><td>On the way</td></tr></tbody></table></div>
  <div><h2>Shipment facts</h2><table><tbody><tr><td>Tracking number</td><td>${id}</td></tr><tr><td>Weight</td><td>2 kg</td></tr></tbody></table></div></div><footer>Private contact details</footer>`;

export const desktopParcelDetails = (id: string, value = id) =>
  `<nav><span>Tracking ID:</span><span>${id}</span><button>Copy</button></nav>
  <main><div><h2>Travel history</h2><div>Wednesday</div><div>On the way</div></div>
  <div><h2>Shipment facts</h2><div>Shipment overview</div>
  <div><div><span>TRACKING NUMBER</span></div><div><span>${value}</span></div>
  <div>Ship date</div><div>Tuesday</div></div></div></main>`;

export const dividedParcelDetails = (id: string) => `
<nav><span>Tracking ID:</span><span>${id}</span><button>Copy</button></nav>
<main><div>Private destination</div>
<h2>Travel history</h2>
<event-list><div>Wednesday</div><div>On the way</div></event-list>
<hr><hr>
<h2>Shipment facts</h2>
<parcel-facts><table><tbody><tr><td><span>TRACKING NUMBER</span></td><td><span>${id}</span></td></tr></tbody></table></parcel-facts>
</main>`;
