import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import type { QuoteSettings } from "../../shared/quotes";
import { useWorkspace } from "../components/Shell";
import { Badge, Button, Card, cx, Dialog, Field, FieldAction, Input, QueryError, ROW_LINK, Select, Skeleton, SkeletonList, Textarea, useConfirm, useToast } from "../components/ui";
import { api } from "../lib/api";
import { money } from "../lib/format";
import { MoneyInput } from "../components/MoneyInput";
import type { Product } from "./Quote";

const CURRENCIES = ["USD", "EUR", "GBP", "CAD", "AUD", "JPY", "INR", "BRL", "CHF", "SEK"];

/** Price book: products reps can add to quotes. Quotes keep their own copy of each line. */
export function ProductsCard() {
  const { wid } = useWorkspace();
  const qc = useQueryClient();
  const toast = useToast();
  const confirm = useConfirm();
  const list = useQuery({ queryKey: ["w", wid, "products", "all"], queryFn: () => api<{ items: Product[] }>(`/w/${wid}/products?all=1`).then((r) => r.items) });
  const [name, setName] = useState("");
  const [sku, setSku] = useState("");
  const [price, setPrice] = useState("");
  const [currency, setCurrency] = useState("USD");
  const refresh = () => qc.invalidateQueries({ queryKey: ["w", wid, "products"] });
  const create = useMutation({
    mutationFn: () => api(`/w/${wid}/products`, { body: { name, sku: sku || null, unit_price_minor: Math.round(parseFloat(price || "0") * 100), currency } }),
    onSuccess: () => {
      setName("");
      setSku("");
      setPrice("");
      refresh();
    },
  });
  const save = useMutation({
    mutationFn: (p: Product) =>
      api(`/w/${wid}/products/${p.id}`, {
        method: "PUT",
        body: { name: p.name, sku: p.sku, description: p.description, unit_price_minor: p.unit_price_minor, currency: p.currency, active: !!p.active },
      }),
    onSuccess: refresh,
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api(`/w/${wid}/products/${id}`, { method: "DELETE" }),
    onSuccess: refresh,
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  const [editing, setEditing] = useState<Product | null>(null);
  return (
    <Card title="Price book">
      <p className="mb-3 text-sm text-muted">Products and services reps can add to quotes. Changing a price never changes quotes already made.</p>
      {list.isLoading && <SkeletonList rows={2} className="mb-4" />}
      {list.error && <QueryError className="mb-4" error={list.error} retry={() => list.refetch()} title="Couldn't load the price book" />}
      {list.data?.length ? (
        <ul className="mb-4 divide-y divide-border">
          {list.data.map((p) => (
            <li
              key={p.id}
              // Clicking the product (not one of its buttons) opens it for editing.
              onClick={(e) => !(e.target as HTMLElement).closest("button, a, input") && !window.getSelection()?.toString() && setEditing(p)}
              className={cx("flex flex-wrap items-center gap-3 rounded py-2 text-sm hover:bg-surface-2/50", ROW_LINK)}
            >
              <span className="min-w-40 flex-1">
                {p.name} {p.sku && <span className="text-xs text-muted">({p.sku})</span>} {!p.active && <Badge>Archived</Badge>}
              </span>
              <span className="tabular-nums">{money(p.unit_price_minor, p.currency)}</span>
              <Button size="sm" variant="ghost" onClick={() => setEditing(p)}>
                Edit
              </Button>
              <Button size="sm" variant="ghost" loading={save.isPending && save.variables?.id === p.id && save.variables.active !== p.active} onClick={() => save.mutate({ ...p, active: p.active ? 0 : 1 })}>
                {p.active ? "Archive" : "Restore"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-danger"
                loading={remove.isPending && remove.variables === p.id}
                onClick={async () =>
                  (await confirm({
                    title: `Delete ${p.name}?`,
                    body: "It's removed from the price book. Quotes that already include it keep their own copy of the line.",
                    action: "Delete product",
                    danger: true,
                  })) && remove.mutate(p.id)
                }
              >
                Delete
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <form
        className="grid gap-2 sm:grid-cols-[1fr_120px_120px_90px_auto] sm:items-start"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (name.trim() && price !== "" && !create.isPending) create.mutate();
        }}
      >
        <Field label="Product" error={create.error?.message}>
          {(p) => <Input {...p} value={name} onChange={(e) => setName(e.target.value)} placeholder="Seat licence" />}
        </Field>
        <Field label="SKU">{(p) => <Input {...p} value={sku} onChange={(e) => setSku(e.target.value)} />}</Field>
        <Field label="Unit price">{(p) => <MoneyInput {...p} currency={currency} value={price} onValueChange={setPrice} />}</Field>
        <Field label="Currency">
          {(p) => (
            <Select {...p} value={currency} onChange={(e) => setCurrency(e.target.value)}>
              {CURRENCIES.map((c) => (
                <option key={c}>{c}</option>
              ))}
            </Select>
          )}
        </Field>
        <FieldAction className="max-sm:pt-0">
          <Button type="submit" className="max-sm:w-full" loading={create.isPending} disabled={!name.trim() || price === ""}>
            Add product
          </Button>
        </FieldAction>
      </form>
      {editing && (
        <EditProduct
          product={editing}
          onClose={() => setEditing(null)}
          onSave={(p) => save.mutateAsync(p).then(() => setEditing(null))}
          pending={save.isPending}
          error={save.error?.message}
        />
      )}
    </Card>
  );
}

/** What every quote starts with: seller details, terms, tax, validity and paper size. */
export function QuoteSettingsCard() {
  const { wid } = useWorkspace();
  const toast = useToast();
  const q = useQuery({ queryKey: ["w", wid, "quote-settings"], queryFn: () => api<QuoteSettings>(`/w/${wid}/quote-settings`) });
  const [s, setS] = useState<QuoteSettings | null>(null);
  const [tax, setTax] = useState("");
  useEffect(() => {
    if (q.data) {
      setS(q.data);
      setTax(q.data.default_tax_bp ? String(q.data.default_tax_bp / 100) : "");
    }
  }, [q.data]);
  const save = useMutation({
    mutationFn: () => api(`/w/${wid}/quote-settings`, { method: "PUT", body: { ...s, default_tax_bp: Math.round(parseFloat(tax || "0") * 100) } }),
    onSuccess: () => toast({ message: "Quote settings saved", tone: "info" }),
    onError: (e) => toast({ message: e.message, tone: "error" }),
  });
  if (!s) {
    return (
      <Card title="Quotes">
        {q.error ? (
          <QueryError error={q.error} retry={() => q.refetch()} title="Couldn't load quote settings" />
        ) : (
          // The form's shape: a wide text box, another, then two rows of two fields.
          <div aria-hidden data-skeleton className="grid gap-3 sm:grid-cols-2">
            <Skeleton className="h-24 sm:col-span-2" />
            <Skeleton className="h-24 sm:col-span-2" />
            {Array.from({ length: 4 }, (_, i) => (
              <Skeleton key={i} className="h-14" />
            ))}
          </div>
        )}
      </Card>
    );
  }
  const set = (patch: Partial<QuoteSettings>) => setS({ ...s, ...patch });
  return (
    <Card title="Quotes">
      <form
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <div className="sm:col-span-2">
          <Field label="Your company details" hint="Printed at the top of every quote. First line is your company name.">
            {(p) => <Textarea {...p} value={s.seller} onChange={(e) => set({ seller: e.target.value })} placeholder={"Acme Inc.\n1 Main Street, Springfield\nbilling@acme.com"} />}
          </Field>
        </div>
        <div className="sm:col-span-2">
          <Field label="Default terms">{(p) => <Textarea {...p} value={s.default_terms} onChange={(e) => set({ default_terms: e.target.value })} placeholder="Payment due within 30 days." />}</Field>
        </div>
        <Field label="Default tax %">{(p) => <Input {...p} type="number" min="0" max="100" step="any" value={tax} onChange={(e) => setTax(e.target.value)} placeholder="0" />}</Field>
        <Field label="Tax label">{(p) => <Input {...p} value={s.tax_label} onChange={(e) => set({ tax_label: e.target.value })} />}</Field>
        <Field label="Quotes are valid for (days)">
          {(p) => <Input {...p} type="number" min="1" max="365" value={s.valid_days} onChange={(e) => set({ valid_days: Number(e.target.value) || 30 })} />}
        </Field>
        <Field label="Paper size">
          {(p) => (
            <Select {...p} value={s.paper} onChange={(e) => set({ paper: e.target.value as QuoteSettings["paper"] })}>
              <option value="letter">US Letter</option>
              <option value="a4">A4</option>
            </Select>
          )}
        </Field>
        <div className="sm:col-span-2">
          <Button type="submit" loading={save.isPending}>
            Save quote settings
          </Button>
        </div>
      </form>
    </Card>
  );
}

function EditProduct({
  product,
  onClose,
  onSave,
  pending,
  error,
}: {
  product: Product;
  onClose: () => void;
  onSave: (p: Product) => Promise<unknown>;
  pending: boolean;
  error?: string;
}) {
  const [name, setName] = useState(product.name);
  const [sku, setSku] = useState(product.sku ?? "");
  const [description, setDescription] = useState(product.description ?? "");
  const [price, setPrice] = useState((product.unit_price_minor / 100).toFixed(2));
  const [currency, setCurrency] = useState(product.currency);
  const valid = name.trim() && price !== "" && Number.isFinite(parseFloat(price)) && parseFloat(price) >= 0;
  return (
    <Dialog open onClose={onClose} title={`Edit ${product.name}`}>
      <form
        className="space-y-3"
        onSubmit={(e: FormEvent) => {
          e.preventDefault();
          if (valid)
            onSave({ ...product, name: name.trim(), sku: sku.trim() || null, description: description.trim() || null, unit_price_minor: Math.round(parseFloat(price) * 100), currency }).catch(() => undefined);
        }}
      >
        <Field label="Product">{(p) => <Input {...p} autoFocus value={name} onChange={(e) => setName(e.target.value)} />}</Field>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="SKU">{(p) => <Input {...p} value={sku} onChange={(e) => setSku(e.target.value)} />}</Field>
          <Field label="Unit price">{(p) => <MoneyInput {...p} currency={currency} value={price} onValueChange={setPrice} />}</Field>
          <Field label="Currency">
            {(p) => (
              <Select {...p} value={currency} onChange={(e) => setCurrency(e.target.value)}>
                {CURRENCIES.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </Select>
            )}
          </Field>
        </div>
        <Field label="Description" hint="Copied onto quote lines when this product is added">
          {(p) => <Textarea {...p} value={description} onChange={(e) => setDescription(e.target.value)} />}
        </Field>
        <p className="text-xs text-muted">Changes apply to new quote lines only; existing quotes keep their prices.</p>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" loading={pending} disabled={!valid}>
            Save product
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
