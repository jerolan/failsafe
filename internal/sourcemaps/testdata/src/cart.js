export function total(cart) {
  // The cart can be empty.
  return cart.items.length;
}

export const discount = (cart, percent) => {
  const value = cart.price * percent;
  return value.missing.field;
};

export const short = (cart) => cart.first.second;

export class Checkout {
  constructor(cart) {
    this.cart = cart;
    if (cart === "bad") throw new Error("constructor failed");
  }
  pay(amount) {
    return this.validate(amount);
  }
  validate(amount) {
    if (!amount.currency.code) throw new Error("no code");
  }
  static create(options) {
    return options.a.b;
  }
  async later(cart) {
    await null;
    return total(cart);
  }
  handler = () => {
    return this.cart.x.y;
  };
}

export const api = {
  load(name) {
    return name.first.second;
  },
  save: function (record) {
    return record.a.b;
  },
};

export function each(list) {
  return list.map((item) => {
    return item.price.value;
  });
}

export function outer(values) {
  function inner(value) {
    const text = "}{ ` /* " + value;
    return value.deep.deeper + text;
  }
  const other = (value) => value;
  return other(inner(values));
}

export function* numbers(list) {
  yield list.a.b;
}
