import { useState } from 'react';
import {
  useWhatsAppTemplates, useCreateLocalTemplate,
  useUpdateTemplate, useDeleteTemplate, WhatsAppTemplate,
} from '@/hooks/useWhatsAppTemplates';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogFooter } from '@/components/ui/dialog';
import { Loader2, Plus, Trash2, Pencil, Search, FileText } from 'lucide-react';

function TemplateDialog({ template, onClose }: { template?: WhatsAppTemplate; onClose: () => void }) {
  const create = useCreateLocalTemplate();
  const update = useUpdateTemplate();
  const [form, setForm] = useState({
    name: template?.name || '',
    language: template?.language || 'fr',
    category: template?.category || 'MARKETING',
    body_text: template?.body_text || '',
  });
  const isEdit = !!template;

  const submit = async () => {
    if (isEdit) await update.mutateAsync({ id: template!.id, ...form });
    else await create.mutateAsync(form);
    onClose();
  };

  return (
    <DialogContent>
      <DialogHeader>
        <DialogTitle>{isEdit ? 'Modifier' : 'Nouveau'} modèle de message</DialogTitle>
      </DialogHeader>
      <div className="space-y-3">
        <div>
          <Label>Nom du modèle</Label>
          <Input
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            placeholder="bienvenue_fr"
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label>Langue</Label>
            <Input value={form.language} onChange={(e) => setForm({ ...form, language: e.target.value })} placeholder="fr" />
          </div>
          <div>
            <Label>Catégorie</Label>
            <Select value={form.category} onValueChange={(v) => setForm({ ...form, category: v })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="MARKETING">MARKETING</SelectItem>
                <SelectItem value="UTILITY">UTILITY</SelectItem>
                <SelectItem value="AUTHENTICATION">AUTHENTICATION</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        <div>
          <Label>Texte du message</Label>
          <Textarea
            rows={5}
            value={form.body_text}
            onChange={(e) => setForm({ ...form, body_text: e.target.value })}
            placeholder="Salut {{1}} 👋 J'ai vu ta demande pour {{2}}. Quel est ton délai ?"
          />
          <p className="text-xs text-muted-foreground mt-1">
            Utilise {`{{1}}, {{2}}…`} — l'IA ou ta campagne remplira les variables selon le lead.
          </p>
        </div>
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={onClose}>Annuler</Button>
        <Button onClick={submit} disabled={create.isPending || update.isPending}>
          {(create.isPending || update.isPending) && <Loader2 className="h-4 w-4 animate-spin mr-1" />}
          Enregistrer
        </Button>
      </DialogFooter>
    </DialogContent>
  );
}

export function TemplatesManager() {
  const { data: templates = [], isLoading } = useWhatsAppTemplates();
  const del = useDeleteTemplate();
  const [search, setSearch] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editing, setEditing] = useState<WhatsAppTemplate | undefined>();

  const filtered = templates.filter((t) => {
    if (!search) return true;
    const q = search.toLowerCase();
    return t.name.toLowerCase().includes(q) || t.body_text.toLowerCase().includes(q);
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row gap-2 sm:items-center sm:justify-between">
        <div>
          <h2 className="font-heading text-lg">Modèles de messages WhatsApp</h2>
          <p className="text-xs text-muted-foreground">
            Crée des modèles réutilisables pour tes séquences, rappels de RDV et campagnes (aucune validation Meta requise).
          </p>
        </div>
        <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
          <DialogTrigger asChild>
            <Button size="sm" onClick={() => setEditing(undefined)}><Plus className="h-4 w-4 mr-1" /> Nouveau modèle</Button>
          </DialogTrigger>
          <TemplateDialog template={editing} onClose={() => setDialogOpen(false)} />
        </Dialog>
      </div>

      <div className="relative">
        <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
        <Input className="pl-8" placeholder="Chercher un modèle…" value={search} onChange={(e) => setSearch(e.target.value)} />
      </div>

      {isLoading ? (
        <div className="flex justify-center py-10"><Loader2 className="h-5 w-5 animate-spin text-primary" /></div>
      ) : filtered.length === 0 ? (
        <div className="text-center py-10 text-sm text-muted-foreground border border-dashed border-border rounded-lg">
          <FileText className="h-6 w-6 mx-auto mb-2 opacity-50" />
          {templates.length === 0 ? 'Aucun modèle — clique sur "Nouveau modèle" pour en créer un' : 'Aucun résultat'}
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map((t) => (
            <div
              key={t.id}
              className="flex items-start justify-between gap-3 p-3 rounded-lg border border-border bg-background/50 hover:border-primary/30 transition-colors"
            >
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="font-medium text-sm font-mono">{t.name}</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground uppercase">{t.language}</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground">{t.category}</span>
                  {t.variables_count > 0 && (
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-primary/20 text-primary">{t.variables_count} var.</span>
                  )}
                </div>
                <p className="text-xs text-muted-foreground mt-1.5 line-clamp-2">{t.body_text}</p>
              </div>
              <div className="flex gap-1 shrink-0">
                <Button size="icon" variant="ghost" onClick={() => { setEditing(t); setDialogOpen(true); }}>
                  <Pencil className="h-3.5 w-3.5" />
                </Button>
                <Button size="icon" variant="ghost" onClick={() => confirm('Supprimer ce modèle ?') && del.mutate(t.id)}>
                  <Trash2 className="h-3.5 w-3.5 text-red-400" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
