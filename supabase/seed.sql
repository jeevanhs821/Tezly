-- Fictional storefront catalogue. Safe to rerun: conflicts are deliberately left unchanged.
insert into public.stores(slug,name) values ('hyderabad-demo','Tezly Hyderabad Demo') on conflict(slug) do nothing;

insert into public.categories(slug,name,emoji,tint,hint,sort_order) values
('fresh-produce','Fresh produce','🥑','#e9f4df','Picked today',1),
('dairy-eggs','Dairy & eggs','🥛','#e7f1fa','Daily essentials',2),
('bakery','Bakery','🥐','#faeadc','Warm & lovely',3),
('snacks','Snacks','🍿','#f9eadf','Little treats',4),
('pantry','Pantry','🫙','#f4eddb','Kitchen staples',5),
('drinks','Drinks','🧃','#e6eff0','Sip something nice',6),
('personal-care','Personal care','🧴','#f3e8f0','Feel-good care',7),
('home-care','Home care','🧹','#e9eafa','Home, refreshed',8)
on conflict(slug) do nothing;

insert into public.delivery_zones(store_id,slug,name,eta_minutes)
select s.id,z.slug,z.name,z.eta from public.stores s cross join (values
('gachibowli','Gachibowli',12),('madhapur','Madhapur',12),('kondapur','Kondapur',10),('jubilee-hills','Jubilee Hills',12)
) as z(slug,name,eta) where s.slug='hyderabad-demo' on conflict(store_id,slug) do nothing;

insert into public.products(category_id,handle,name,brand,emoji,badge)
select c.id,p.handle,p.name,p.brand,p.emoji,p.badge from (values
('avocado-ripe','Fresh produce','Avocado, ripe & ready','Green Grove','🥑','JUST RIGHT'),
('farm-fresh-eggs','Dairy & eggs','Farm fresh eggs','Sunny Side','🥚','FARM FRESH'),
('sourdough-loaf','Bakery','Sourdough sandwich loaf','Oven & Oak','🍞','BAKED TODAY'),
('sea-salt-chips','Snacks','Sea salt kettle chips','Good Mood','🥔','CROWD FAVE'),
('alphonso-mangoes','Fresh produce','Alphonso mangoes','Sunbasket','🥭','IN SEASON'),
('whole-milk','Dairy & eggs','Creamy whole milk','Meadow Daily','🥛','DAILY PICK'),
('chocolate-almonds','Snacks','Dark chocolate almonds','Cocoa Cloud','🍫','A LITTLE TREAT'),
('orange-juice','Drinks','Cold-pressed orange juice','Citrus Club','🍊','NO ADDED SUGAR'),
('basmati-rice','Pantry','Basmati rice','Field & Grain','🍚','PANTRY HERO'),
('peanut-butter','Pantry','Stone-ground peanut butter','Nutterly','🥜','JUST PEANUTS'),
('greek-yogurt','Dairy & eggs','Greek yogurt, honey','Little Spoon','🍯','CREAMY GOODNESS'),
('butter-croissants','Bakery','Butter croissants','Oven & Oak','🥐','BAKED TODAY'),
('coconut-water','Drinks','Tender coconut water','Palm Day','🥥','EASY DOES IT'),
('baby-spinach','Fresh produce','Baby spinach','Green Grove','🥬','PICKED TODAY'),
('hand-wash','Personal care','Gentle hand wash','Kindred','🧴','GENTLE CARE'),
('dish-soap','Home care','Lemon dish soap','Bright Home','🍋','FRESH HOME'),
('cherry-tomatoes','Fresh produce','Cherry tomatoes','Green Grove','🍅','PICKED TODAY'),
('masala-chai','Pantry','Masala chai blend','Chai Chapter','🍵','COMFORT IN A CUP'),
('cultured-butter','Dairy & eggs','Salted cultured butter','Meadow Daily','🧈','CULTURED & CREAMY'),
('sparkling-lime','Drinks','Sparkling lime water','Fizzy Folk','🍋','A BRIGHT SIP'),
('fresh-paneer','Dairy & eggs','Fresh paneer','Meadow Daily','🧀','MADE FRESH'),
('whole-wheat-pasta','Pantry','Whole wheat pasta','Field & Grain','🍝','PANTRY HERO'),
('tomato-pasta-sauce','Pantry','Tomato pasta sauce','Sunday Table','🍅','SLOW SIMMERED'),
('red-onions','Fresh produce','Red onions','Green Grove','🧅','PICKED TODAY')
) as p(handle,category_name,name,brand,emoji,badge) join public.categories c on c.name=p.category_name
on conflict(handle) do nothing;

insert into public.product_variants(product_id,sku,unit,price_paise,mrp_paise,max_per_order)
select p.id,p.handle||'-each',x.unit,x.price*100,x.mrp*100,6 from (values
('avocado-ripe','2 pcs',119,145),('farm-fresh-eggs','6 pcs',58,65),('sourdough-loaf','400 g',89,105),
('sea-salt-chips','100 g',49,60),('alphonso-mangoes','500 g',149,179),('whole-milk','500 ml',34,36),
('chocolate-almonds','120 g',129,155),('orange-juice','250 ml',69,79),('basmati-rice','1 kg',119,145),
('peanut-butter','340 g',169,199),('greek-yogurt','150 g',65,75),('butter-croissants','2 pcs',79,95),
('coconut-water','200 ml',39,45),('baby-spinach','100 g',39,49),('hand-wash','250 ml',99,125),
('dish-soap','500 ml',79,95),('cherry-tomatoes','200 g',55,69),('masala-chai','100 g',89,110),
('cultured-butter','100 g',62,70),('sparkling-lime','330 ml',59,69),('fresh-paneer','200 g',89,105),
('whole-wheat-pasta','400 g',79,95),('tomato-pasta-sauce','250 g',99,119),('red-onions','500 g',34,42)
) as x(handle,unit,price,mrp) join public.products p on p.handle=x.handle
on conflict(sku) do nothing;

insert into public.inventory(store_id,variant_id,quantity)
select s.id,v.id,x.qty from public.stores s cross join (values
('avocado-ripe',14),('farm-fresh-eggs',22),('sourdough-loaf',9),('sea-salt-chips',28),('alphonso-mangoes',8),
('whole-milk',24),('chocolate-almonds',12),('orange-juice',16),('basmati-rice',30),('peanut-butter',10),
('greek-yogurt',18),('butter-croissants',7),('coconut-water',21),('baby-spinach',0),('hand-wash',11),
('dish-soap',13),('cherry-tomatoes',6),('masala-chai',15),('cultured-butter',19),('sparkling-lime',17),
('fresh-paneer',8),('whole-wheat-pasta',14),('tomato-pasta-sauce',9),('red-onions',20)
) as x(handle,qty) join public.product_variants v on v.sku=x.handle||'-each'
where s.slug='hyderabad-demo' on conflict(store_id,variant_id) do nothing;
