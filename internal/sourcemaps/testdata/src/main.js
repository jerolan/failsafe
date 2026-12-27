import { api, Checkout, discount, each, numbers, outer, short, total } from "./cart.js";

const cases = {
  function: () => total({}),
  arrow: () => discount({ price: 1 }, 2),
  short: () => short({}),
  constructor: () => new Checkout("bad"),
  method: () => new Checkout({}).pay({}),
  static: () => Checkout.create({}),
  async: () => new Checkout({}).later({}),
  field: () => new Checkout({}).handler(),
  object: () => api.load({}),
  property: () => api.save({}),
  callback: () => each([{}]),
  nested: () => outer({}),
  generator: () => [...numbers({})],
};
window.run = async function run(name) {
  try {
    await cases[name]();
  } catch (error) {
    return error.stack;
  }
};
window.names = Object.keys(cases);
