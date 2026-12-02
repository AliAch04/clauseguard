"""
Génère un jeu de données e-commerce reproductible.
Par défaut : 50 000 clients, 500 produits, 1 000 000 commandes,
environ 2 000 000 lignes de commande et 1 000 000 paiements.
"""
import argparse
import random
from datetime import date, datetime, timedelta

import mysql.connector

VILLES = [
    ("Rabat", "Rabat-Sale-Kenitra"), ("Sale", "Rabat-Sale-Kenitra"),
    ("Temara", "Rabat-Sale-Kenitra"), ("Casablanca", "Casablanca-Settat"),
    ("Mohammedia", "Casablanca-Settat"), ("Marrakech", "Marrakech-Safi"),
    ("Fes", "Fes-Meknes"), ("Tanger", "Tanger-Tetouan-Al Hoceima"),
    ("Agadir", "Souss-Massa"), ("Oujda", "Oriental")
]
PRENOMS = ["Amine", "Sara", "Youssef", "Salma", "Omar", "Nadia",
           "Mehdi", "Imane", "Hamza", "Lina", "Adam", "Aya"]
NOMS = ["Alaoui", "Bennani", "Idrissi", "Tazi", "Fassi", "Amrani",
        "Khalfi", "Mansouri", "Lahlou", "Berrada"]
CATEGORIES = ["Informatique", "Telephonie", "Maison", "Sport", "Livres",
              "Audio", "Accessoires", "Electromenager", "Mode", "Jouets"]
STATUTS = ["EN_ATTENTE", "PAYEE", "EXPEDIEE", "LIVREE", "ANNULEE"]
MODES = ["CARTE", "VIREMENT", "ESPECES", "WALLET"]

def chunks(items, size):
    for i in range(0, len(items), size):
        yield items[i:i + size]

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--orders", type=int, default=1_000_000)
    p.add_argument("--clients", type=int, default=50_000)
    p.add_argument("--products", type=int, default=500)
    p.add_argument("--batch", type=int, default=5000)
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=3306)
    p.add_argument("--user", default="root")
    p.add_argument("--password", default="")
    p.add_argument("--database", default="ecommerce_lab")
    p.add_argument("--seed", type=int, default=42)
    args = p.parse_args()
    random.seed(args.seed)

    cnx = mysql.connector.connect(
        host=args.host, port=args.port, user=args.user,
        password=args.password, database=args.database,
        autocommit=False
    )
    cur = cnx.cursor()
    try:
        # Les tables de référence sont régénérées ; le schéma doit déjà exister.
        cur.execute("SET FOREIGN_KEY_CHECKS=0")
        for t in ("paiements", "lignes_commande", "commandes", "stocks",
                  "produits", "categories", "clients"):
            cur.execute(f"DELETE FROM {t}")
        for t in ("paiements", "lignes_commande", "commandes", "produits",
                  "categories", "clients"):
            cur.execute(f"ALTER TABLE {t} AUTO_INCREMENT = 1")
        cur.execute("SET FOREIGN_KEY_CHECKS=1")
        cnx.commit()

        print("Insertion des catégories...")
        cur.executemany("INSERT INTO categories(libelle) VALUES (%s)",
                        [(x,) for x in CATEGORIES])
        cnx.commit()

        print(f"Insertion de {args.products:,} produits...")
        products = []
        for i in range(1, args.products + 1):
            cat = random.randint(1, len(CATEGORIES))
            products.append((cat, f"Produit_{i:05d}",
                             round(random.uniform(20, 5000), 2), 1))
        for batch in chunks(products, args.batch):
            cur.executemany(
                "INSERT INTO produits(id_categorie,nom,prix,actif) VALUES (%s,%s,%s,%s)",
                batch)
            cnx.commit()
        cur.executemany("INSERT INTO stocks(id_produit,quantite,seuil_alerte) VALUES (%s,%s,%s)",
                        [(i, random.randint(0, 2000), random.randint(5, 30))
                         for i in range(1, args.products + 1)])
        cnx.commit()

        print(f"Insertion de {args.clients:,} clients...")
        start = date(2019, 1, 1)
        client_rows = []
        for i in range(1, args.clients + 1):
            ville, region = random.choice(VILLES)
            nom = f"{random.choice(PRENOMS)} {random.choice(NOMS)}"
            email = f"client{i}@example.test"
            inscription = start + timedelta(days=random.randint(0, 2200))
            statut = random.choice(["ACTIF", "ACTIF", "ACTIF", "INACTIF"])
            client_rows.append((nom, email, ville, region, inscription, statut))
        for batch in chunks(client_rows, args.batch):
            cur.executemany(
                "INSERT INTO clients(nom,email,ville,region,date_inscription,statut) "
                "VALUES (%s,%s,%s,%s,%s,%s)", batch)
            cnx.commit()

        print(f"Insertion de {args.orders:,} commandes, lignes et paiements...")
        order_batch, line_batch, payment_batch = [], [], []
        base_dt = datetime(2021, 1, 1)
        for order_id in range(1, args.orders + 1):
            client_id = random.randint(1, args.clients)
            dt = base_dt + timedelta(
                days=random.randint(0, 2100),
                seconds=random.randint(0, 86399))
            status = random.choices(STATUTS, weights=[5, 15, 10, 65, 5])[0]
            city, _ = random.choice(VILLES)
            n_lines = random.randint(1, 3)
            lines = []
            total = 0.0
            chosen = random.sample(range(1, args.products + 1),
                                    k=min(n_lines, args.products))
            for product_id in chosen:
                qty = random.randint(1, 5)
                price = round(random.uniform(20, 5000), 2)
                total += qty * price
                lines.append((order_id, product_id, qty, price))
            order_batch.append((client_id, dt, status, round(total, 2), city))
            line_batch.extend(lines)
            payment_status = "ACCEPTE" if status != "ANNULEE" else "REMBOURSE"
            payment_batch.append((order_id, dt + timedelta(minutes=random.randint(1, 120)),
                                  random.choice(MODES), round(total, 2), payment_status))

            if len(order_batch) >= args.batch:
                cur.executemany(
                    "INSERT INTO commandes(id_client,date_commande,statut,montant_total,ville_livraison) "
                    "VALUES (%s,%s,%s,%s,%s)", order_batch)
                cur.executemany(
                    "INSERT INTO lignes_commande(id_commande,id_produit,quantite,prix_unitaire) "
                    "VALUES (%s,%s,%s,%s)", line_batch)
                cur.executemany(
                    "INSERT INTO paiements(id_commande,date_paiement,mode_paiement,montant,statut) "
                    "VALUES (%s,%s,%s,%s,%s)", payment_batch)
                cnx.commit()
                order_batch.clear()
                line_batch.clear()
                payment_batch.clear()
                if order_id % 100_000 == 0:
                    print(f"  {order_id:,} commandes insérées")

        if order_batch:
            cur.executemany(
                "INSERT INTO commandes(id_client,date_commande,statut,montant_total,ville_livraison) "
                "VALUES (%s,%s,%s,%s,%s)", order_batch)
            cur.executemany(
                "INSERT INTO lignes_commande(id_commande,id_produit,quantite,prix_unitaire) "
                "VALUES (%s,%s,%s,%s)", line_batch)
            cur.executemany(
                "INSERT INTO paiements(id_commande,date_paiement,mode_paiement,montant,statut) "
                "VALUES (%s,%s,%s,%s,%s)", payment_batch)
            cnx.commit()

        print("Terminé.")
        for table in ("clients", "produits", "commandes", "lignes_commande", "paiements"):
            cur.execute(f"SELECT COUNT(*) FROM {table}")
            print(f"{table}: {cur.fetchone()[0]:,} lignes")
    except Exception:
        cnx.rollback()
        raise
    finally:
        cur.close()
        cnx.close()

if __name__ == "__main__":
    main()
